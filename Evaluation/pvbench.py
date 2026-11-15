"""Prepare PV-bench T3 residual goals without copying human proofs or tactics."""
from __future__ import annotations

import hashlib
import re
from pathlib import Path

from common import write_json

LIBRARIES = (
    ('sets', 'SetsClass'), ('unifysl', 'Logic'), ('compcert_lib', 'compcert.lib'),
    ('auxlibs', 'AUXLib'), ('flocq/src', 'Flocq'), ('coq-record-update/src', 'RecordUpdate'),
    ('fixedpoints', 'FP'), ('MonadLib', 'MonadLib'), ('tracelib', 'TraceLib'),
    ('listlib', 'ListLib'), ('MaxMinLib', 'MaxMinLib'), ('GraphLib', 'GraphLib'),
    ('SumLib', 'SumLib'), ('SeparationLogic', 'SimpleC.SL'), ('Common', 'SimpleC.Common'),
    ('examples', 'SimpleC.EE'), ('stdlib', 'SimpleC.StdLib'),
)
MARKER = re.compile(r'\(\* PVBENCH_SLOT_(\d+)_(BEGIN|END) \*\)')
NAME = r"[A-Za-z_][\w']*"


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def mask_coq(text: str, strings=True) -> str:
    """Mask nested comments and optionally strings, preserving character offsets."""
    result = list(text)
    depth, quoted, i = 0, False, 0
    while i < len(text):
        pair, char = text[i:i + 2], text[i]
        comment = depth > 0 or (not quoted and pair == '(*')
        if depth:
            width = 2 if pair in ('(*', '*)') else 1
            if pair == '(*':
                depth += 1
            elif pair == '*)':
                depth -= 1
        elif quoted:
            width = 2 if pair == '""' else 1
            if char == '"' and width == 1:
                quoted = False
        elif pair == '(*':
            depth, width = 1, 2
        elif char == '"':
            quoted, width = True, 1
        else:
            i += 1
            continue
        if comment or strings:
            for j in range(i, i + width):
                if result[j] != '\n':
                    result[j] = ' '
        i += width
    if depth or quoted:
        raise ValueError('Unterminated Coq comment or string')
    return ''.join(result)


def sentences(text: str) -> list[str]:
    """Split vernacular at unquoted periods followed by whitespace or EOF."""
    masked, clean = mask_coq(text), mask_coq(text, strings=False)
    result, start = [], 0
    for match in re.finditer(r'\.(?=\s|$)', masked):
        value = clean[start:match.end()].strip()
        if value:
            result.append(value)
        start = match.end()
    if masked[start:].strip():
        raise ValueError('Unterminated Coq sentence')
    return result


def mappings() -> list[str]:
    result = []
    for directory, logical in LIBRARIES:
        result.extend(['-R', f'/opt/qcp/Rocq/{directory}', logical])
    return [*result, '-Q', '/opt/qcp/Rocq/algorithms', 'Algorithms', '-R', 'benchmarks', 'PVbench']


def task_template(goal: str, automatic: str, reference: str, module: str) -> tuple[str, list[str]]:
    """Derive required residual statements from VC_Correct, never from reference bodies."""
    automatic_names = set(re.findall(
        rf'\b(?:Lemma|Theorem|Definition|Fact|Corollary)\s+({NAME})\b', mask_coq(automatic)))
    required, in_interface = [], False
    for command in sentences(goal):
        if re.fullmatch(r'Module\s+Type\s+VC_Correct\s*\.', command):
            if in_interface:
                raise ValueError('Duplicate VC_Correct interface')
            in_interface = True
        elif in_interface and re.fullmatch(r'End\s+VC_Correct\s*\.', command):
            in_interface = False
        elif in_interface:
            match = re.fullmatch(rf'(?:Axiom|Parameter)\s+({NAME})\s*:\s*({NAME})\s*\.', command)
            if match:
                if match[1] not in automatic_names:
                    required.append((match[1], match[2]))
            elif not re.fullmatch(rf'Include\s+{NAME}\s*\.', command):
                raise ValueError(f'Unsupported VC_Correct member: {command[:120]}')
    if in_interface or not required or len({name for name, _ in required}) != len(required):
        raise ValueError('Expected distinct residual obligations in VC_Correct')
    # Only imports and scope commands may survive from the manual reference module.
    imports, inside_proof = [], False
    for source in (goal, reference):
        inside_proof = False
        for command in sentences(source):
            if re.match(r'Proof\b', command):
                inside_proof = True
            elif re.fullmatch(r'(?:Qed|Defined|Abort|Admitted)\s*\.', command):
                inside_proof = False
            elif not inside_proof and re.match(
                    r'(?:(?:From\s+[\w.\x27]+\s+)?Require\s+(?:Import\s+|Export\s+)?|'
                    r'(?:Import|Export)\s+|(?:Local\s+|Global\s+)?(?:Open|Close)\s+Scope\s+)', command):
                if '_proof_manual' in command:
                    raise ValueError('Reference manual imports another manual answer')
                if command not in imports:
                    imports.append(command)
    imports.extend([f'Require Import {module}_goal.', f'Require Import {module}_proof_auto.'])
    blocks = ['\n'.join(dict.fromkeys(imports)), '']
    for i, (name, proposition) in enumerate(required, 1):
        blocks.append(f'Lemma {name} : {proposition}.\n(* PVBENCH_SLOT_{i:04d}_BEGIN *)\n'
                      f'Proof.\nAdmitted.\n(* PVBENCH_SLOT_{i:04d}_END *)\n')
    return '\n'.join(blocks), [name for name, _ in required]


def split_slots(source: str) -> tuple[list[str], list[str]]:
    fixed, bodies, offset, opening, number = [], [], 0, None, 0
    for match in MARKER.finditer(source):
        if match[2] == 'BEGIN':
            if opening is not None or int(match[1]) != number + 1:
                raise ValueError('Invalid proof slot ordering')
            fixed.append(source[offset:match.end()])
            opening, number = match.end(), int(match[1])
        else:
            if opening is None or int(match[1]) != number:
                raise ValueError('Unmatched proof slot marker')
            bodies.append(source[opening:match.start()])
            offset, opening = match.start(), None
    if opening is not None or not bodies:
        raise ValueError('Missing proof slots')
    return [*fixed, source[offset:]], bodies


def validate_manual(template: str, candidate: str, partial=False) -> int:
    """Admit only completed proof slots; declarations and task inputs stay fixed."""
    fixed, expected = split_slots(template)
    actual, bodies = split_slots(candidate)
    if fixed != actual or len(expected) != len(bodies):
        raise ValueError('Changed theorem declarations, imports, or proof markers')
    for i, body in enumerate(bodies, 1):
        code = mask_coq(body)
        ending = '(?:Qed|Defined|Admitted)' if partial else '(?:Qed|Defined)'
        match = re.fullmatch(r'\s*Proof\s*\.(.*?)\b' + ending + r'\s*\.\s*', code, re.S)
        if not match:
            raise ValueError(f'Slot {i}: expected a complete Proof...Qed/Defined block')
        forbidden = re.search(
            r'\b(?:Admitted|Admit|admit|Abort|Save|Axioms?|Parameters?|Conjecture|'
            r'Hypotheses|Hypothesis|Variables?|Context|Require|Import|Export|Load|'
            r'Declare|Module|Section|End|Include|Set|Unset|Add|Remove|Redirect|'
            r'Definition|Fixpoint|CoFixpoint|Lemma|Theorem|Fact|Remark|Corollary|Proposition|'
            r'Proof|Qed|Defined|exact_no_check|vm_cast_no_check|native_cast_no_check)\b', match[1])
        if forbidden:
            raise ValueError(f'Slot {i}: forbidden proof command {forbidden[0]}')
    return len(bodies)


def discover(repo: Path) -> list[str]:
    return sorted(str(p.parent.parent.relative_to(repo / 'benchmarks'))
                  for p in (repo / 'benchmarks').rglob('rocq/solution_annotated.c'))


def resolve_cases(repo: Path, selected: list[str]) -> list[str]:
    available, result = discover(repo), []
    for case in selected:
        if Path(case).is_absolute() or '..' in Path(case).parts:
            raise ValueError('PV-bench cases must be benchmark-relative paths or unique names')
        matches = [name for name in available if name == case or Path(name).name == case]
        if len(matches) != 1:
            raise ValueError(f'PV-bench case must identify exactly one problem: {case} ({len(matches)} matches)')
        if matches[0] in result:
            raise ValueError('Duplicate PV-bench case; use repeats')
        result.append(matches[0])
    return result


def dependencies(repo: Path, initial: dict[str, bytes]) -> dict[str, bytes]:
    """Copy explicit PVbench imports transitively, refusing manual proof dependencies."""
    files, pending = dict(initial), list(initial)
    while pending:
        relative = pending.pop()
        if not relative.endswith('.v'):
            continue
        code = mask_coq(files[relative].decode())
        names = re.findall(r'\bPVbench(?:\.[A-Za-z_][\w\x27]*)+', code)
        for statement in re.finditer(r'\bFrom\s+(PVbench[\w.\x27]*)\s+Require\s+(?:Import|Export)\s+([^.]*)\.', code):
            names.extend(statement[1] + '.' + name for name in statement[2].split())
        for name in names:
            parts = name.split('.')[1:]
            while parts:
                path = Path('benchmarks', *parts).with_suffix('.v')
                if (repo / path).is_file():
                    break
                parts.pop()
            else:
                continue
            relative = path.as_posix()
            if relative in files:
                continue
            if '_proof_manual' in path.name:
                raise ValueError(f'Forbidden reference manual dependency: {relative}')
            source = repo / path
            if source.is_symlink() or not source.resolve().is_relative_to(repo.resolve()):
                raise ValueError(f'Dataset dependency escapes checkout: {relative}')
            files[relative] = source.read_bytes()
            pending.append(relative)
    return files


class PVBench:
    def prepare(self, config: dict, case: str, destination: Path) -> dict:
        repo = Path(config['pvbench_path']).resolve()
        case = resolve_cases(repo, [case])[0]
        root = repo / 'benchmarks' / case
        manuals = list((root / 'rocq').rglob('*_proof_manual.v'))
        if len(manuals) != 1:
            raise ValueError(f'Expected one manual module for {case}')
        manual = manuals[0]
        stem = manual.name.removesuffix('_proof_manual.v')
        goal = manual.with_name(stem + '_goal.v')
        auto = manual.with_name(stem + '_proof_auto.v')
        check = manual.with_name(stem + '_goal_check.v')
        module = 'PVbench.' + '.'.join(manual.parent.relative_to(repo / 'benchmarks').parts) + '.' + stem
        template, obligations = task_template(goal.read_text(), auto.read_text(), manual.read_text(), module)
        relative = manual.relative_to(repo).as_posix()
        files = {relative: template.encode()}
        for path in (goal, auto, check, root / 'problem.md', root / 'solution.c', root / 'rocq/solution_annotated.c'):
            if path.is_symlink() or not path.resolve().is_relative_to(repo):
                raise ValueError(f'Unsafe dataset file: {path}')
            files[path.relative_to(repo).as_posix()] = path.read_bytes()
        files = dependencies(repo, files)
        import shlex
        files['_CoqProject'] = (shlex.join(mappings()) + '\n' + '\n'.join(
            shlex.quote(name) for name in sorted(files) if name.endswith('.v')) + '\n').encode()
        files['check.sh'] = ("#!/bin/sh\nexec python3 /opt/evaluation/pvbench_grade.py feedback "
                             "--metadata /config/task.json --workspace /work --seconds "
                             f"{config['grade_seconds']} \"$@\"\n").encode()
        metadata = {'dataset': 'pvbench', 'split': 't3', 'id': case, 'case': case, 'target': relative,
                    'compile_args': mappings(), 'check_command': ['bash', 'check.sh', '--partial'],
                    'manuals': {relative: template}, 'obligations': obligations,
                    'files': {name: digest(data) for name, data in files.items()},
                    'protocol': 'pvbench-t3-residual-goals-no-reference-tactics-v1'}
        destination.mkdir(parents=True)
        for name, data in files.items():
            target = destination / 'workspace' / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        write_json(destination / 'metadata.json', metadata)
        return metadata

    def prompt(self, metadata: dict, variant: str) -> str:
        from datasets import TOOLS_PROMPT
        prompt = f"""Complete the {len(metadata['obligations'])} missing Rocq/Coq proofs in {metadata['target']}.
This is PV-bench T3 proof generation for {metadata['case']}. The current directory contains only this problem and its dependencies.
Edit only the interiors of PVBENCH_SLOT_* markers. Keep statements, imports, markers, and dependency sources unchanged.
Human proof bodies, custom Ltac definitions, auxiliary proof lemmas, and proof comments have been removed from the manual answer module.
You may write your own local tactics and use assert for helper lemmas inside proof slots. End every proof with Qed. or Defined.
Do not use admits, new axioms, proof-checking bypasses, or modify build settings. Fixed proof_auto admissions are trusted QCP results; do not edit them.
The image provides Coq 8.20.1 and compiled QCP libraries. Local project dependencies have been compiled.
Read the problem, annotated C, definitions and goals. Run bash check.sh --partial for intermediate compiler feedback while slots remain admitted.
PARTIAL_BUILD_OK is not a pass. Finish with bash check.sh, which requires all proofs and fresh compilation plus coqchk.
A natural-language claim alone is not a solution. The final grader independently checks the saved sources offline.
"""
        return prompt + (TOOLS_PROMPT if variant == 'tools' else '')

    def verification_command(self, mode: str, seconds: int) -> list[str]:
        return ['python3', '/opt/evaluation/pvbench_grade.py', mode, '--seconds', str(seconds)]
