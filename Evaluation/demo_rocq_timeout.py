#!/usr/bin/env python3
"""Show the last completed and in-progress Rocq sentences in a real timed-out trial."""

import argparse
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--switch', default='pvbench-dsh', help='OPAM switch with Rocq and the native build dependencies')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9_.+-]+', args.switch) or args.switch in {'.', '..'}:
        parser.error('--switch must name an installed OPAM switch')

    repo = Path(__file__).resolve().parent.parent
    native = repo / 'packages/experimental/tool-rocq/native'
    build = f'_build/{args.switch}'
    with TemporaryDirectory(prefix='rocq-timeout-demo-') as temporary:
        opam = ['opam', 'exec', f'--switch={args.switch}', '--']
        subprocess.run([*opam, 'make', '-C', str(native), f'BUILD_DIR={build}', 'build'], check=True, stdout=subprocess.DEVNULL)
        source = Path(temporary) / 'Demo.v'
        source.write_text('Goal forall P : Prop, P -> P.\n  intros P H.\n  exact H.\nQed.\n')
        candidate = 'intros P H.\ndo 100000000 idtac.\n'
        trial = subprocess.run([
            *opam, str(native / build / 'default/ProofStateDiff/proof_state_diff.exe'),
            '--file', str(source), '--line', '2', '--column', '3', '--no-project',
            '--try-stdin', '--trial-progress-bytes', '4096', '--timeout', '1',
        ], cwd=temporary, input=candidate, text=True, capture_output=True, timeout=15)
        frames = [json.loads(line) for line in trial.stdout.splitlines()]

    terminal = frames[-1] if frames else {}
    if trial.returncode != 124 or terminal.get('error', {}).get('code') != 'TIMEOUT':
        raise SystemExit(f'Expected a native TIMEOUT (exit 124), got {trial.returncode}: {terminal} {trial.stderr}')
    observations = [frame for frame in frames if frame.get('phase') == 'candidate' and frame.get('event') in {'started', 'completed'}]
    if len(observations) < 2:
        raise SystemExit('The prover timed out before it emitted two candidate observations.')
    completed, started = observations[-2:]
    if completed['event'] != 'completed' or started['event'] != 'started' or not completed['state']:
        raise SystemExit('The prover timed out without the expected completed and in-progress observations.')
    goal = completed['state']['proof']['goals'][0]
    print('Rocq trial timed out after 1 second.')
    for label, frame in [('Last completed sentence', completed), ('Last sentence observed in progress', started)]:
        line = frame['position']['line'] - frame['candidateStart']['line'] + 1
        print(f"{label}: candidate line {line} ({frame['text']})")
    print('Last confirmed proof state:')
    for hyp in goal['hypotheses']:
        print(f"{', '.join(hyp['names'])} : {hyp['type']}")
    print(f"⊢ {goal['goal']}")


if __name__ == '__main__':
    main()
