#!/usr/bin/env python3
"""Real-model smoke of rejected and accepted rocq_try calls inside the evaluation jail."""
from __future__ import annotations
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import HERE, write_json, load_config
from datasets import CoqStoq, DATASETS
from runner import run

SUBJECT = 'Lemma trial_subject : True.\nProof.\n  exact 0.\nQed.\n'


class TrialSmoke(CoqStoq):
    def prepare(self, config: dict, theorem_id: int, destination: Path) -> dict:
        workspace = destination / 'workspace'
        workspace.mkdir(parents=True)
        (workspace / 'Subject.v').write_text(SUBJECT)
        prefix = 'Lemma checked : True.\n'
        (workspace / 'Result.v').write_text(prefix + 'Proof. Admitted.\n')
        (workspace / '_CoqProject').write_text('-Q . TrialSmoke\nResult.v\n')
        metadata = {'dataset': 'coqstoq', 'id': theorem_id, 'split': 'test', 'target': 'Result.v',
                    'compile_args': ['-Q', '.', 'TrialSmoke'], 'proof_prefix': prefix, 'proof_suffix': '',
                    'check_command': ['coqc', 'Result.v']}
        write_json(destination / 'metadata.json', metadata)
        return metadata

    def prompt(self, metadata: dict, variant: str) -> str:
        return ('This is a rocq_try integration check. Make these three rocq_try calls in order. The first two operate on '
                'Subject.v at line 3 column 3: first code="idtac. exact 0.", then code="exact I." with steps={"start":1,"end":1}. '
                'Third, read the FIRST trial result using its returned result reference with steps={"start":1,"end":1}; omit file/line/column/code in this call. '
                'Read all results. Do not modify Subject.v. Do not call other prover tools or delegate. '
                'Then replace only Result.v\'s Proof. Admitted. with Proof. exact I. Qed., compile it with coqc -Q . TrialSmoke Result.v, '
                'and finish. An unsuccessful candidate is expected feedback, not a reason to stop.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', default='dsh-coqstoq:local')
    args = parser.parse_args()
    config = load_config(HERE / 'config.example.json', {'ids': [0], 'repeats': 1, 'variants': ['tools'], 'max_seconds': 240})
    config.update(image=args.image, output='Evaluation/runs/rocq-try-smoke', cpus=8, memory='16g')
    previous = DATASETS['coqstoq']
    DATASETS['coqstoq'] = TrialSmoke()
    try:
        root = run(config)
    finally:
        DATASETS['coqstoq'] = previous
    attempt = root / '0/tools/001'
    rows = [json.loads(line) for line in (attempt / 'events.jsonl').read_text().splitlines() if line.startswith('{')]
    calls = [row for row in rows if row.get('type') == 'tool_call' and row.get('tool') == 'rocq_try']
    results = {row['callId']: row for row in rows if row.get('type') == 'tool_result'}
    if len(calls) != 3 or any(results[call['callId']]['status'] != 'completed' for call in calls):
        raise RuntimeError(f'Missing completed trial calls: {attempt}')
    if 'Last valid state before error:' not in str(results[calls[0]['callId']]):
        raise RuntimeError('Rejected candidate lost its last valid state')
    if 'Candidate steps' in str(results[calls[0]['callId']]) or 'Last valid state before error:' not in str(results[calls[0]['callId']]):
        raise RuntimeError('Default feedback did not return the final environment')
    if calls[1]['input'].get('steps') != {'start': 1, 'end': 1} or '[1] exact I.' not in str(results[calls[1]['callId']]):
        raise RuntimeError('Selected sentence trace was not exercised')
    if 'Prefix cache: miss.' not in str(results[calls[0]['callId']]) or 'Prefix cache: hit.' not in str(results[calls[1]['callId']]):
        raise RuntimeError('The second trial did not reuse the unchanged prefix')
    if set(calls[2]['input']) != {'result', 'steps'} or 'not re-executed' not in str(results[calls[2]['callId']]):
        raise RuntimeError('The result view did not reuse frozen trial feedback')
    if '[1] idtac.' not in str(results[calls[2]['callId']]):
        raise RuntimeError('The result view did not select the first trial')
    if (attempt / 'workspace/Subject.v').read_text() != SUBJECT:
        raise RuntimeError('Trial source was modified')
    if json.loads((attempt / 'result.json').read_text())['status'] != 'pass':
        raise RuntimeError(f'Final proof failed: {attempt}')
    print(f'PASS: rejected and accepted trials; frozen result read; source unchanged; final proof checked: {root}')


if __name__ == '__main__':
    main()
