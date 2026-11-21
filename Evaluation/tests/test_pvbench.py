"""Keyless PV-bench checks for answer removal and immutable offline grading inputs."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import load_config, HERE
from datasets import DATASETS, TOOLS_PROMPT
from pvbench import task_template, validate_manual, resolve_cases, dependencies, digest, mask_coq
from pvbench_grade import checked_files, build_order, discard_preflight_target_artifacts

GOAL = '''Require Import Coq.Init.Logic.
Definition subject := True.
Definition automatic := True.
Definition subject_split_goal := True.
Module Type VC_Correct.
Axiom proof_of_subject : subject.
Axiom proof_of_automatic : automatic.
End VC_Correct.
'''
AUTO = 'Lemma proof_of_automatic : automatic. Proof. Admitted.'
REFERENCE = '''Require Import Coq.Init.Logic.
(* The reference-only answer is exact I. *)
Local Ltac secret_solver := exact I.
Tactic Notation "secret" := exact I.
Lemma hidden_helper : True. Proof. exact I. Qed.
Lemma proof_of_subject_split_goal : subject_split_goal. Proof. secret_solver. Qed.
Lemma proof_of_subject : subject. Proof. exact I. Qed.
'''


class PVBenchTests(unittest.TestCase):
    def template(self):
        return task_template(GOAL, AUTO, 'PVbench.Example.test')[0]

    def test_residual_goals_exclude_tactics_comments_helpers_and_split_proofs(self):
        template, names = task_template(GOAL, AUTO, 'PVbench.Example.test')
        self.assertEqual(names, ['proof_of_subject'])
        self.assertIn('Lemma proof_of_subject : subject.', template)
        for forbidden in ('Ltac', 'secret', 'hidden_helper', 'exact I', 'reference-only',
                          'proof_of_subject_split_goal', 'Lemma proof_of_automatic'):
            self.assertNotIn(forbidden, template)
        self.assertEqual(template.count('Admitted.'), 1)

    def test_preparation_does_not_read_manual_answer_imports_or_bodies(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            rocq = root / 'benchmarks/Task/rocq'
            rocq.mkdir(parents=True)
            for name, source in {'test_goal.v': GOAL, 'test_proof_auto.v': AUTO,
                                 'test_goal_check.v': 'Require Import PVbench.Task.rocq.test_proof_manual.',
                                 'solution_annotated.c': ''}.items():
                (rocq / name).write_text(source)
            for name in ('problem.md', 'solution.c'):
                (rocq.parent / name).touch()
            answer = rocq / 'test_proof_manual.v'
            answer.write_text(REFERENCE + '\nRequire Import PVbench.HiddenLibrary.\nLocal Open Scope string.')
            (root / 'benchmarks/HiddenLibrary.v').write_text('Definition hint := True.')
            config = {'pvbench_path': str(root), 'grade_seconds': 60}
            adapter = DATASETS['pvbench']
            before = adapter.prepare(config, 'Task', root / 'first')
            answer.write_bytes(b'\xff')
            self.assertEqual(before, adapter.prepare(config, 'Task', root / 'second'))
            self.assertNotIn('benchmarks/HiddenLibrary.v', before['files'])
            self.assertNotIn('HiddenLibrary', before['manuals'][before['target']])
            self.assertNotIn('Open Scope string', before['manuals'][before['target']])

    def test_only_slot_proofs_can_change_and_bypasses_are_rejected(self):
        template = self.template()
        solved = template.replace('Proof.\nAdmitted.', 'Proof. exact I. Qed.')
        self.assertEqual(validate_manual(template, solved), 1)
        self.assertEqual(validate_manual(template, template, partial=True), 1)
        self.assertEqual(validate_manual(template, solved.replace('exact I.',
                         'let solve := ltac:(exact I) in solve.')), 1)
        with self.assertRaises(ValueError):
            validate_manual(template, template)
        with self.assertRaises(ValueError):
            validate_manual(template, solved.replace('subject.', 'False.', 1))
        for body in ('admit.', 'exact_no_check I.', 'vm_cast_no_check I.', 'native_cast_no_check I.',
                     'Unset Guard Checking. exact I.', 'Axiom bad : True.', 'Require Import Evil.',
                     'exact I. Qed. Lemma extra : True. Proof. exact I.'):
            with self.subTest(body=body), self.assertRaises(ValueError):
                validate_manual(template, solved.replace('exact I.', body))

    def test_unsupported_interface_and_manual_imports_fail_closed(self):
        for goal in (GOAL.replace('Axiom proof_of_subject : subject.',
                                  'Axiom proof_of_subject : forall x, x = x.'),
                     'Require Import PVbench.Other_proof_manual.\n' + GOAL):
            with self.assertRaises(ValueError):
                task_template(goal, AUTO, 'PVbench.test')
        self.assertEqual(mask_coq('"(* quoted *)" (* nested (* x *) *) kept').strip(), 'kept')
        with self.assertRaises(ValueError):
            mask_coq('(* unterminated')

    def test_fixed_sources_are_checked_and_candidate_outputs_are_ignored(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            template = self.template()
            (root / 'manual.v').write_text(template.replace('Proof.\nAdmitted.', 'Proof. exact I. Qed.'))
            (root / 'goal.v').write_text(GOAL)
            (root / 'manual.vo').write_bytes(b'forged compiler output')
            metadata = {'manuals': {'manual.v': template},
                        'files': {'manual.v': digest(template.encode()), 'goal.v': digest(GOAL.encode())}}
            self.assertEqual(set(checked_files(metadata, root, False)), {'manual.v', 'goal.v'})
            (root / 'goal.v').write_text(GOAL.replace('True', 'False'))
            with self.assertRaisesRegex(ValueError, 'Modified fixed input'):
                checked_files(metadata, root, False)
            (root / 'goal.v').unlink()
            (root / 'goal.v').symlink_to(root / 'manual.v')
            with self.assertRaisesRegex(ValueError, 'escapes'):
                checked_files(metadata, root, False)

    def test_agent_receives_precompiled_dependencies_without_admitted_target_artifacts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sources = ('goal.v', 'subject_proof_manual.v', 'subject_goal_check.v')
            for name in sources:
                source = root / name
                for suffix in ('.v', '.vo', '.vos', '.vok', '.glob'):
                    source.with_suffix(suffix).touch()
                (root / f'.{source.stem}.aux').touch()
            metadata = {'files': dict.fromkeys(sources), 'manuals': {'subject_proof_manual.v': ''}}
            discard_preflight_target_artifacts(metadata, root)
            self.assertEqual({path.name for path in root.iterdir()},
                             {*sources, 'goal.vo', 'goal.vos', 'goal.vok', 'goal.glob', '.goal.aux'})

    def test_dependencies_never_copy_another_reference_manual(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            lib = root / 'benchmarks/Shared'
            lib.mkdir(parents=True)
            (lib / 'helper.v').write_text('Definition useful := True.')
            initial = {'benchmarks/Task/goal.v': b'From PVbench.Shared Require Import helper.'}
            copied = dependencies(root, initial)
            self.assertEqual(set(copied), {*initial, 'benchmarks/Shared/helper.v'})
            (lib / 'answer_proof_manual.v').write_text('Lemma answer : True. Proof. exact I. Qed.')
            with self.assertRaisesRegex(ValueError, 'Forbidden reference manual'):
                dependencies(root, {'benchmarks/Task/goal.v': b'Require Import PVbench.Shared.answer_proof_manual.'})
            groundtruth = lib / 'groundtruth'
            groundtruth.mkdir()
            (groundtruth / 'proof_lib.v').write_text('Lemma support : True. Proof. exact I. Qed.')
            with self.assertRaisesRegex(ValueError, 'Forbidden reference proof library'):
                dependencies(root, {'benchmarks/Task/goal.v': b'Require Import PVbench.Shared.groundtruth.proof_lib.'})

    def test_case_paths_and_coqdep_cannot_escape_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for folder in ('A/example', 'B/example'):
                (root / 'benchmarks' / folder / 'rocq').mkdir(parents=True)
                (root / 'benchmarks' / folder / 'rocq/solution_annotated.c').touch()
            self.assertEqual(resolve_cases(root, ['A/example']), ['A/example'])
            for case in ('example', '../example', '/etc/passwd', 'unknown'):
                with self.assertRaises(ValueError):
                    resolve_cases(root, [case])
            self.assertEqual(build_order('goal.v manual.v', ['goal.v', 'manual.v'], root, root / 'stdlib'),
                             ['goal.v', 'manual.v'])
            for output in ('goal.v /etc/host.v', 'goal.v'):
                with self.assertRaises(ValueError):
                    build_order(output, ['goal.v', 'manual.v'], root, root / 'stdlib')

    def test_both_groups_share_task_prompt(self):
        metadata = {'target': 'manual.v', 'case': 'Example', 'obligations': ['proof_of_subject']}
        dataset = DATASETS['pvbench']
        self.assertEqual(dataset.prompt(metadata, 'tools'), dataset.prompt(metadata, 'native') + TOOLS_PROMPT)
        self.assertNotIn('--partial', dataset.verification_command('grade', 60))
        self.assertEqual(load_config(HERE / 'config.example.json')['dataset'], 'coqstoq')


if __name__ == '__main__':
    unittest.main()
