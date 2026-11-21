"""Compile PV-bench fixed inputs and submitted slots in a fresh offline project."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import tempfile
import time

from common import write_json
from pvbench import digest, validate_manual


class CheckFailure(ValueError):
    """A phase-tagged compiler failure distinguishes broken inputs from failed proofs."""

    def __init__(self, phase: str, source: str, message: str):
        super().__init__(message)
        self.phase, self.source = phase, source


def run(command: list[str], root: Path, deadline: float, phase: str, source='') -> str:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise CheckFailure(phase, source, 'Offline compiler deadline expired')
    environment = os.environ.copy()
    for name in ('COQPATH', 'COQLIB', 'COQCORELIB'):
        environment.pop(name, None)
    print('+ ' + shlex.join(command), flush=True)
    process = subprocess.Popen(command, cwd=root, env=environment, text=True,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    try:
        output, _ = process.communicate(timeout=remaining)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        output, _ = process.communicate()
        print(output, end='', flush=True)
        raise CheckFailure(phase, source, 'Offline compiler deadline expired') from None
    print(output, end='', flush=True)
    if process.returncode:
        raise CheckFailure(phase, source, f'{command[0]} exited {process.returncode}')
    return output


def build_order(output: str, sources: list[str], root: Path, stdlib: Path) -> list[str]:
    requested = {(root / name).resolve(): name for name in sources}
    trusted = (Path('/opt/qcp/Rocq'), stdlib.resolve())
    result = []
    for value in shlex.split(output):
        path = (root / value).resolve()
        if path in requested:
            if requested[path] not in result:
                result.append(requested[path])
        elif path.suffix == '.v' and any(path.is_relative_to(directory) for directory in trusted):
            if not path.with_suffix('.vo').is_file():
                raise ValueError(f'Missing compiled fixed library: {path}')
        else:
            raise ValueError(f'Unexpected coqdep input: {value}')
    if set(result) != set(sources):
        raise ValueError('coqdep omitted task sources')
    return result


def compile_sources(root: Path, metadata: dict, seconds: int, partial: bool) -> dict:
    deadline = time.monotonic() + seconds
    args = metadata['compile_args']
    version = run(['coqc', '--version'], root, deadline, 'toolchain')
    if 'version 8.20.1' not in version:
        raise ValueError('PV-bench requires Coq 8.20.1; rebuild the PV-bench image')
    stdlib = Path(run(['coqc', '-where'], root, deadline, 'toolchain').strip())
    sources = sorted(name for name in metadata['files'] if name.endswith('.v'))
    output = run(['coqdep', *args, '-sort', *sources], root, deadline, 'dependencies')
    order = build_order(output, sources, root, stdlib)
    for name in order:
        submitted = name in metadata['manuals'] or name.endswith('_goal_check.v')
        run(['coqc', *args, name], root, deadline,
            'submitted_proof' if submitted else 'fixed_input', name)
    checks = [name for name in sources if name.endswith('_goal_check.v')]
    if not checks:
        raise ValueError('No goal_check module in fixed inputs')
    if not partial:
        command = ['coqchk', *args, '-silent']
        for name in [*metadata['manuals'], *checks]:
            module = 'PVbench.' + name.removeprefix('benchmarks/').removesuffix('.v').replace('/', '.')
            command.extend(['-norec', module])
        run(command, root, deadline, 'kernel_check')
    return {'status': 'partial_build_ok' if partial else 'pass', 'case': metadata['case'],
            'manual_proof_slots': len(metadata['obligations']), 'goal_checks': len(checks),
            'protocol': metadata['protocol']}


def checked_files(metadata: dict, workspace: Path, partial: bool) -> dict[str, bytes]:
    files = {}
    root = workspace.resolve()
    for name, checksum in metadata['files'].items():
        path = workspace / name
        if path.is_symlink() or not path.resolve().is_relative_to(root):
            raise ValueError(f'Input escapes workspace: {name}')
        data = path.read_bytes()
        if name in metadata['manuals']:
            validate_manual(metadata['manuals'][name], data.decode(), partial)
        elif digest(data) != checksum:
            raise ValueError(f'Modified fixed input: {name}')
        files[name] = data
    return files


def discard_preflight_target_artifacts(metadata: dict, workspace: Path) -> None:
    """Keep precompiled dependencies without distributing artifacts built from admitted slots."""
    for name in metadata['files']:
        if name not in metadata['manuals'] and not name.endswith('_goal_check.v'):
            continue
        source = workspace / name
        for suffix in ('.vo', '.vos', '.vok', '.glob'):
            source.with_suffix(suffix).unlink(missing_ok=True)
        source.with_name(f'.{source.stem}.aux').unlink(missing_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['preflight', 'grade', 'feedback'])
    parser.add_argument('--seconds', type=int, required=True)
    parser.add_argument('--workspace', type=Path, default=Path('/work'))
    parser.add_argument('--metadata', type=Path, default=Path('/inputs/metadata.json'))
    parser.add_argument('--partial', action='store_true')
    args = parser.parse_args()
    if args.seconds <= 0:
        parser.error('--seconds must be positive')
    partial = args.partial or args.mode == 'preflight'
    result = {'status': 'error'}
    try:
        metadata = json.loads(args.metadata.read_text())
        workspace = Path('/submission') if args.mode == 'grade' else args.workspace
        files = checked_files(metadata, workspace, partial)
        if args.mode == 'preflight':
            result = compile_sources(workspace, metadata, args.seconds, partial=True)
            discard_preflight_target_artifacts(metadata, workspace)
        else:
            with tempfile.TemporaryDirectory(prefix='pvbench-grade-') as temporary:
                root = Path(temporary)
                for name, data in files.items():
                    if name.endswith('.v'):
                        target = root / name
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(data)
                result = compile_sources(root, metadata, args.seconds, partial)
        print('PARTIAL_BUILD_OK (not a pass)' if partial else 'PASS', flush=True)
    except CheckFailure as error:
        result = {'status': 'fail' if error.phase in ('submitted_proof', 'kernel_check') else 'error',
                  'phase': error.phase, 'source': error.source, 'error': str(error)}
    except (ValueError, UnicodeError, FileNotFoundError) as error:
        result = {'status': 'fail' if args.mode != 'preflight' else 'error', 'error': str(error)}
    except OSError as error:
        result = {'status': 'error', 'error': str(error)}
    if args.mode != 'feedback':
        write_json(Path('/result') / ('grade.json' if args.mode == 'grade' else 'preflight.json'), result)
    if result['status'] not in ('pass', 'partial_build_ok'):
        print(result['status'].upper() + ': ' + result['error'], flush=True)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
