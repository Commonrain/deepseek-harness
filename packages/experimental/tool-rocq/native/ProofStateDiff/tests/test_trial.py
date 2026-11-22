"""Disposable real-prover trials preserve source and inherit its full local environment."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

BINARY = None
FIXTURES = Path(__file__).parent / 'fixtures'


class TrialTests(unittest.TestCase):
    def trial(self, path, code, line=3, column=3, expected=0, extra=()):
        before = path.read_bytes()
        result = subprocess.run([str(BINARY), '--file', str(path), '--line', str(line), '--column', str(column),
                                 '--try-stdin', *extra], input=code, text=True, capture_output=True, timeout=90)
        self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
        self.assertEqual(path.read_bytes(), before)
        return json.loads(result.stdout)

    def test_replaces_failed_statement_and_keeps_incomplete_proof(self):
        result = self.trial(FIXTURES / 'Failure.v', 'exact I.')
        self.assertEqual(result['initialState']['proof']['goals'][0]['goal'], 'True')
        self.assertEqual(result['state']['proof']['goals'], [])
        self.assertIsNotNone(result['state']['proof'])
        self.assertEqual([step['sentence']['text'] for step in result['changes']], ['exact I.'])
        self.assertGreaterEqual(result['timing']['totalSeconds'], 0)
        closed = self.trial(FIXTURES / 'Failure.v', 'exact I. Qed.')
        self.assertIsNone(closed['state']['proof'])

    def test_failure_returns_last_valid_candidate_state_and_stops(self):
        result = self.trial(FIXTURES / 'Identity.v', 'intros P HP.\nexact 0.\nexact HP.', expected=3)
        self.assertEqual(result['error']['phase'], 'candidate')
        self.assertEqual(result['error']['details']['sentence']['text'], 'exact 0.')
        goal = result['lastSuccessfulState']['proof']['goals'][0]
        self.assertEqual(goal['goal'], 'P')
        self.assertEqual([hyp['names'] for hyp in goal['hypotheses']], [['P'], ['HP']])
        self.assertEqual(len(result['changes']), 2)
        self.assertIsNone(result['state'])
        # A following call starts at the original base even after an earlier partial success.
        fresh = self.trial(FIXTURES / 'Identity.v', 'intros P HP. exact HP.')
        self.assertEqual(fresh['initialState'], result['initialState'])
        self.assertEqual(fresh['state']['proof']['goals'], [])

    def test_prefix_failure_does_not_run_candidate(self):
        result = self.trial(FIXTURES / 'Failure.v', 'idtac "MUST_NOT_RUN".', line=4, expected=3)
        self.assertEqual(result['error']['phase'], 'prefix')
        self.assertEqual(result['changes'], [])
        self.assertEqual(result['lastSuccessfulState']['proof']['goals'][0]['goal'], 'True')

    def test_parse_failure_preserves_preceding_candidate_steps(self):
        result = self.trial(FIXTURES / 'Identity.v', 'intros P HP.\nthis is invalid !!!', expected=3)
        self.assertEqual(result['error']['code'], 'PARSE_ERROR')
        self.assertEqual(result['error']['phase'], 'candidate')
        self.assertEqual(len(result['changes']), 1)
        self.assertEqual(result['lastSuccessfulState']['proof']['goals'][0]['goal'], 'P')

    def test_real_sections_notation_scopes_bullets_and_local_tactics(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'Environment.v'
            path.write_text('From Coq Require Import ZArith Lia.\nSection S.\n'
                            'Variable x : Z.\nLocal Open Scope Z_scope.\n'
                            'Local Notation "\'dbl\'" := (x + x).\n'
                            'Local Ltac finish := lia.\n'
                            'Lemma subject : dbl = 2*x /\\ x=x.\nProof.\n  exact 0.\nQed.\nEnd S.\n')
            result = self.trial(path, 'split.\n- finish.\n- reflexivity.\nQed.', line=9)
            self.assertIsNone(result['state']['proof'])
            self.assertGreater(len(result['changes']), 3)

    def test_parse_error_at_original_anchor_can_be_replaced_and_eof_can_append(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'Broken.v'
            path.write_text('Goal True.\nProof.\nthis is invalid !!!\n')
            result = self.trial(path, 'exact I. Qed.', column=1)
            self.assertIsNone(result['state']['proof'])
            path.write_text('Goal True.\nProof.\n')
            result = self.trial(path, 'exact I.', column=1)
            self.assertIsNone(result['anchor'])
            self.assertEqual(result['state']['proof']['goals'], [])

    def test_missing_period_preserves_partial_state_and_candidate_error(self):
        for code in ('intros P HP. exact HP', 'intros P HP.\nexact HP'):
            with self.subTest(code=code):
                result = self.trial(FIXTURES / 'Identity.v', code, expected=3)
                self.assertEqual(result['error']['code'], 'PARSE_ERROR')
                self.assertEqual(result['error']['phase'], 'candidate')
                self.assertEqual(len(result['changes']), 1)
                self.assertEqual(result['lastSuccessfulState']['proof']['goals'][0]['goal'], 'P')
                self.assertGreater(result['error']['details']['range']['start']['column'], 0)

    def test_past_column_inserts_after_the_complete_line(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'Subject.v'
            first = 'Goal True. Proof. (* α *)'
            path.write_bytes((first + '\r\nQed.\r\n').encode())
            result = self.trial(path, 'exact I.', line=1, column=999)
            point = {'line': 1, 'column': len(first) + 1, 'byte': len(first.encode())}
            self.assertEqual(result['anchor'], {'start': point, 'end': point})
            self.assertEqual(result['candidateStart']['line'], 1)
            self.assertEqual(result['state']['proof']['goals'], [])

    def test_past_column_inside_a_multiline_sentence_fails_before_the_candidate(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'Subject.v'
            path.write_text('Goal\n  True.\n')
            result = self.trial(path, 'Check True.', line=1, column=999, expected=3)
            self.assertEqual(result['error']['phase'], 'prefix')
            self.assertEqual(result['error']['code'], 'PARSE_ERROR')
            self.assertEqual(result['changes'], [])

    def test_past_file_appends_with_or_without_a_final_newline(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'Subject.v'
            for source in ('Goal True.\nProof.', 'Goal True.\nProof.\n', ''):
                with self.subTest(source=source):
                    path.write_text(source)
                    code = 'exact I. Qed.' if source else 'Goal True. exact I. Qed.'
                    result = self.trial(path, code, line=999, column=999)
                    self.assertIsNone(result['anchor'])
                    self.assertIsNone(result['state']['proof'])

    def test_chdir_prefix_is_applied_once_and_anchor_and_suffix_are_not_applied(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'sub').mkdir()
            path = root / 'Subject.v'
            for source, line, code in (
                ('Cd "sub".\nGoal True.\nProof.\nexact 0.\nQed.\n', 4, 'exact I.'),
                ('Goal True.\nProof.\nexact 0.\nQed.\nCd "sub".\n', 3, 'Cd "sub". exact I.'),
                ('Goal True.\nProof.\nCd "sub".\nQed.\n', 3, 'Cd "sub". exact I.'),
            ):
                with self.subTest(source=source):
                    path.write_text(source)
                    result = self.trial(path, code, line=line, column=1)
                    self.assertEqual(result['state']['proof']['goals'], [])

    def test_given_up_goals_and_timeouts_are_not_proof_success(self):
        shelved = self.trial(FIXTURES / 'Failure.v', 'shelve.')
        self.assertEqual(len(shelved['state']['proof']['shelvedGoals']), 1)
        timeout = self.trial(FIXTURES / 'Failure.v', 'do 100000000 idtac.', expected=124, extra=('--timeout', '0.5'))
        self.assertEqual(timeout['error']['code'], 'TIMEOUT')
        self.assertIsNone(timeout['state'])
        empty = self.trial(FIXTURES / 'Failure.v', ' ', expected=2)
        self.assertEqual(empty['error']['code'], 'INVALID_ARGUMENTS')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True, type=Path)
    args, remaining = parser.parse_known_args()
    BINARY = args.binary.resolve()
    unittest.main(argv=[__file__, *remaining])
