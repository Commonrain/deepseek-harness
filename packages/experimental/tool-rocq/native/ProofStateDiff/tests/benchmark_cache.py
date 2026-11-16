"""Compare one-shot and cached trials at an unchanged real-project source position; no model calls."""
import argparse
import json
from pathlib import Path
import statistics
import subprocess
import tempfile
import time


def summary(rows):
    return {key: statistics.median(row[key] for row in rows) for key in rows[0]}


def sample(started, result):
    return {'wallSeconds': time.perf_counter() - started, **result['timing']}


def semantic(result):
    return {key: result.get(key) for key in ('status', 'initialState', 'state', 'lastSuccessfulState', 'anchor', 'candidateStart')}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', required=True, type=Path)
    parser.add_argument('--file', required=True, type=Path)
    parser.add_argument('--line', required=True, type=int)
    parser.add_argument('--column', type=int, default=1)
    parser.add_argument('--code', required=True)
    parser.add_argument('--repeats', type=int, default=5)
    parser.add_argument('--project-root', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('coq_args', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error('--repeats must be positive')
    command = [str(args.binary.resolve()), '--file', str(args.file.resolve()), '--line', str(args.line),
               '--column', str(args.column), '--try-stdin']
    project = [] if args.project_root is None else ['--project-root', str(args.project_root.resolve())]
    native_args = args.coq_args
    cold = []
    expected = None
    for _ in range(args.repeats):
        started = time.perf_counter()
        outcome = subprocess.run([*command, *project, *native_args], input=args.code, text=True,
                                 capture_output=True, timeout=90)
        result = json.loads(outcome.stdout)
        if outcome.returncode not in (0, 3) or 'timing' not in result:
            raise RuntimeError(outcome.stdout + outcome.stderr)
        cold.append(sample(started, result))
        expected = semantic(result)
    with tempfile.TemporaryFile(mode='w+') as stderr:
        started = time.perf_counter()
        worker = subprocess.Popen([*command, '--cache-worker', *project, *native_args], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=stderr, text=True)
        try:
            ready = json.loads(worker.stdout.readline())
            if ready.get('operation') != 'cache-ready':
                raise RuntimeError(ready)
            cached = []
            for index in range(args.repeats + 1):
                if index:
                    started = time.perf_counter()
                worker.stdin.write(json.dumps({'code': args.code}) + '\n')
                worker.stdin.flush()
                frame = json.loads(worker.stdout.readline())
                result = frame['result']
                if frame['exitCode'] not in (0, 3) or semantic(result) != expected:
                    raise RuntimeError(f'Cold/warm semantics differ: {result}')
                expected_cache = 'miss' if index == 0 else 'hit'
                if result.get('cache') != expected_cache:
                    raise RuntimeError(f'Expected {expected_cache}: {result}')
                cached.append(sample(started, result))
        finally:
            worker.stdin.close()
            try:
                worker.wait(timeout=10)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait()
            worker.stdout.close()
    report = {'workload': {'file': str(args.file), 'line': args.line, 'column': args.column,
                           'code': args.code, 'repeats': args.repeats},
              'clock': 'Wall time includes native process startup for one-shot and first cached query; excludes model/network and dependency build.',
              'oneShot': cold, 'cachedFirst': cached[0], 'cachedWarm': cached[1:],
              'medianOneShot': summary(cold), 'medianWarm': summary(cached[1:]), 'stateEquivalent': True}
    text = json.dumps(report, indent=2) + '\n'
    if args.output:
        args.output.write_text(text)
    print(text, end='')


if __name__ == '__main__':
    main()
