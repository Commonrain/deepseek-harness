"""Exercise the native CLI and replay its deltas through real Coq/Rocq execution."""

import argparse
import copy
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path


HERE = Path(__file__).resolve().parent
BINARY = None
COQSTOQ_ROOT = None


def flattened(goal):
    goal = copy.deepcopy(goal)
    goal["hypotheses"] = [
        {"name": name, "type": hyp["type"], "body": hyp["body"]}
        for hyp in goal["hypotheses"]
        for name in hyp["names"]
    ]
    return goal


def canonical_state(state):
    if state["proof"] is None:
        return {"proof": None}
    return {"proof": {key: [flattened(goal) for goal in goals]
                      for key, goals in state["proof"].items()}}


def replay(records):
    entries = {}
    proof = None
    for record in records:
        if record["status"] != "ok":
            assert record["delta"] is None
            break
        delta = record["delta"]
        for removed in delta["removed"]:
            previous = entries.pop(removed["id"])
            assert previous == {**flattened(removed), "locations": removed["locations"]}
        for added in delta["added"]:
            assert added["id"] not in entries
            entries[added["id"]] = flattened(added)
        for updated in delta["updated"]:
            goal = entries[updated["id"]]
            for field in ("name", "goal", "locations"):
                if field in updated:
                    assert goal[field] == updated[field]["before"]
                    goal[field] = updated[field]["after"]
            if "hypotheses" in updated:
                patch = updated["hypotheses"]
                hyps = {hyp["name"]: hyp for hyp in goal["hypotheses"]}
                for removed in patch["removed"]:
                    assert hyps.pop(removed["name"]) == removed
                for added in patch["added"]:
                    assert added["name"] not in hyps
                    hyps[added["name"]] = added
                for changed in patch["updated"]:
                    assert hyps[changed["before"]["name"]] == changed["before"]
                    hyps[changed["after"]["name"]] = changed["after"]
                goal["hypotheses"] = [hyps[name] for name in patch["orderAfter"]]
        if delta["orderAfter"] is None:
            assert not entries
            proof = None
        else:
            proof = {}
            for group, ids in delta["orderAfter"].items():
                assert all(group in entries[identifier]["locations"] for identifier in ids)
                proof[group] = [{key: value for key, value in entries[identifier].items() if key != "locations"}
                                for identifier in ids]
    return {"proof": proof}


class NativeCliTests(unittest.TestCase):
    def query(self, file, line=1, column=1, changes="none", extra=(), code=0, cwd=None, env=None):
        command = [str(BINARY), "--file", str(file), "--line", str(line), "--column", str(column),
                   "--changes", changes, *extra]
        result = subprocess.run(command, capture_output=True, text=True, timeout=90, cwd=cwd, env=env)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["schemaVersion"], 1)
        self.assertEqual(data["status"], "ok" if code == 0 else "error")
        return data

    def fixture(self, name, **kwargs):
        return self.query(HERE / "fixtures" / name, **kwargs)

    def temporary_query(self, text, **kwargs):
        with tempfile.TemporaryDirectory(prefix="proof-state-test-") as directory:
            source = Path(directory) / "Input.v"
            source.write_bytes(text.encode())
            return self.query(source, **kwargs)

    def test_identity_snapshot_and_prefix_reconstruction(self):
        data = self.fixture("Identity.v", line=3, column=5, changes="prefix")
        goal = data["state"]["proof"]["goals"][0]
        actual = {
            "sentence": data["sentence"]["text"], "declaration": data["declaration"]["name"],
            "goal": goal["goal"], "hypotheses": goal["hypotheses"],
            "changes": [{"sentence": item["sentence"]["text"],
                         "opened": item["delta"]["proofOpened"], "closed": item["delta"]["proofClosed"],
                         "added": len(item["delta"]["added"]), "removed": len(item["delta"]["removed"])}
                        for item in data["changes"]],
        }
        expected = json.loads((HERE / "expected/identity.json").read_text())
        self.assertEqual(actual, expected)
        self.assertEqual(replay(data["changes"]), canonical_state(data["state"]))
        self.assertEqual(data["changes"][0]["delta"]["removed"], [])

    def test_sentence_mode_selects_one_change(self):
        data = self.fixture("Identity.v", line=3, column=5, changes="sentence")
        self.assertEqual(len(data["changes"]), 1)
        self.assertEqual(data["changes"][0]["sentence"], data["sentence"])
        self.assertEqual(data["initialState"]["proof"]["goals"][0]["goal"], "forall P : Prop, P -> P")

    def test_default_mode_omits_changes(self):
        data = self.fixture("Identity.v", line=3, column=5)
        self.assertNotIn("changes", data)
        self.assertEqual(data["state"]["proof"]["goals"][0]["goal"], "P")

    def test_goal_free_proof_differs_from_closed_proof(self):
        open_proof = self.fixture("Identity.v", line=4, column=5)
        self.assertEqual(open_proof["state"]["proof"]["goals"], [])
        closed = self.fixture("Identity.v", line=5, column=2, changes="prefix")
        self.assertEqual(closed["state"], {"proof": None})
        self.assertTrue(closed["changes"][-1]["delta"]["proofClosed"])
        self.assertEqual(replay(closed["changes"]), closed["state"])

    def test_bullets_are_sentences(self):
        data = self.fixture("Identity.v", line=11, column=3, changes="prefix")
        self.assertEqual(data["sentence"]["text"], "-")
        self.assertEqual(data["declaration"]["name"], "split_example")
        self.assertEqual(replay(data["changes"]), canonical_state(data["state"]))

    def test_shelved_goals_keep_their_membership(self):
        data = self.fixture("Shelf.v", line=4, column=4, changes="prefix")
        self.assertEqual(len(data["state"]["proof"]["shelvedGoals"]), 1)
        self.assertEqual(replay(data["changes"]), canonical_state(data["state"]))

    def test_local_definitions_are_exported(self):
        data = self.temporary_query("Goal True.\npose (n := 1).\nexact I.\nQed.\n", line=2, column=2, changes="prefix")
        hyps = data["state"]["proof"]["goals"][0]["hypotheses"]
        self.assertEqual(hyps, [{"names": ["n"], "type": "nat", "body": "1"}])
        self.assertEqual(replay(data["changes"]), canonical_state(data["state"]))

    def test_failure_stops_the_prefix(self):
        data = self.fixture("Failure.v", line=4, column=4, changes="prefix", code=3)
        self.assertIsNone(data["state"])
        self.assertEqual(data["completedThrough"], 2)
        self.assertEqual(data["error"]["code"], "EXECUTION_FAILED")
        self.assertEqual(data["error"]["details"]["sentence"]["text"], "exact 0.")
        self.assertEqual(data["changes"][-1]["status"], "error")
        self.assertIsNone(data["changes"][-1]["delta"])
        self.assertEqual(len(data["changes"]), 3)

    def test_failure_keeps_last_valid_context_in_every_history_mode(self):
        text = "Lemma failing : forall P : Prop, P -> P.\nProof.\nintros P HP.\nexact 0.\nexact HP.\nQed.\n"
        for mode in ("none", "sentence", "prefix"):
            for target in (4, 5):
                with self.subTest(mode=mode, target=target):
                    data = self.temporary_query(text, line=target, changes=mode, code=3)
                    self.assertIsNone(data["state"])
                    self.assertEqual(data["completedThrough"], 3)
                    self.assertEqual(data["error"]["details"]["sentence"]["text"], "exact 0.")
                    goal = data["lastSuccessfulState"]["proof"]["goals"][0]
                    self.assertEqual(goal["goal"], "P")
                    self.assertEqual(goal["hypotheses"], [{"names": ["P"], "type": "Prop", "body": None},
                                                          {"names": ["HP"], "type": "P", "body": None}])
                    if mode == "none":
                        self.assertNotIn("changes", data)

    def test_failure_before_a_proof_has_no_invented_goals(self):
        data = self.temporary_query("Check missing_definition.\nGoal True.\n", line=2, code=3)
        self.assertEqual(data["completedThrough"], 0)
        self.assertEqual(data["lastSuccessfulState"], {"proof": None})
        self.assertIsNone(data["state"])

    def test_parallel_tactics_are_rejected_before_spawning_workers(self):
        data = self.temporary_query("Goal True /\\ True.\nProof.\nsplit.\npar: exact I.\nQed.\n",
                                    line=4, column=2, changes="prefix", code=3)
        self.assertEqual(data["error"]["code"], "EXECUTION_FAILED")
        self.assertIn("par: selector requires worker management", data["diagnostics"][0]["message"])
        self.assertIsNone(data["state"])

    def test_unicode_scalars_crlf_and_same_line_sentences(self):
        text = "Lemma u (* 😀 *) (α : Prop) : α -> α. Proof. intro H. exact H. Qed.\r\n"
        column = text.index("exact H.") + 1
        data = self.temporary_query(text, column=column, changes="prefix")
        self.assertEqual(data["sentence"]["text"], "exact H.")
        self.assertEqual(data["sentence"]["range"]["start"]["column"], column)
        self.assertEqual(data["sentence"]["range"]["start"]["byte"], len(text[:column - 1].encode()))
        self.assertEqual(replay(data["changes"]), canonical_state(data["state"]))

    def test_end_cursor_selects_the_preceding_sentence(self):
        data = self.fixture("Identity.v", line=3, column=15)
        self.assertEqual(data["sentence"]["text"], "intros P HP.")

    def test_whitespace_and_standalone_comments_have_no_sentence(self):
        data = self.fixture("Identity.v", line=6, code=2)
        self.assertEqual(data["error"]["code"], "NO_SENTENCE")
        data = self.fixture("Unicode.v", column=5, code=2)
        self.assertEqual(data["error"]["code"], "NO_SENTENCE")

    def test_position_and_cli_validation(self):
        for line, column, expected in [(0, 1, "INVALID_ARGUMENTS"), (1, 1000, "INVALID_POSITION"), (1000, 1, "INVALID_POSITION")]:
            with self.subTest(line=line, column=column):
                data = self.fixture("Identity.v", line=line, column=column, code=2)
                self.assertEqual(data["error"]["code"], expected)

    def test_parse_error_is_structured(self):
        data = self.temporary_query("Lemma broken : .\n", column=2, code=2)
        self.assertEqual(data["error"]["code"], "PARSE_ERROR")
        self.assertNotIn("lastSuccessfulState", data)

    def test_parse_error_after_target_does_not_invalidate_earlier_state(self):
        data = self.temporary_query("Goal True.\nexact I.\nQed.\nLemma broken : .\n", line=2, column=2)
        self.assertEqual(data["state"]["proof"]["goals"], [])

    def test_event_budget_failure(self):
        data = self.fixture("Identity.v", extra=["--max-events", "1"], code=2)
        self.assertEqual(data["error"]["code"], "EVENT_LIMIT")

    def test_coq_argument_parser_exit_preserves_json_result(self):
        data = self.fixture("Identity.v", extra=["--", "-Q"], code=1)
        self.assertEqual(data["error"]["code"], "ROCQ_TERMINATED")

    def test_explicit_project_file_and_conflicting_options(self):
        with tempfile.TemporaryDirectory(prefix="proof-project-file-") as directory:
            root = Path(directory)
            project = root / "settings.conf"
            project.write_text("-arg -w -arg -all\n")
            data = self.fixture("Identity.v", extra=["--project-file", str(project)])
            self.assertEqual(data["project"]["projectFile"], str(project))
            data = self.fixture("Identity.v", extra=["--no-project", "--project-file", str(project)], code=2)
            self.assertEqual(data["error"]["code"], "INVALID_ARGUMENTS")

    def test_wall_clock_budget_failure(self):
        # Initialization alone exceeds this deadline; the outer process budget remains generous.
        data = self.fixture("Identity.v", extra=["--timeout", "0.000001"], code=124)
        self.assertEqual(data["error"]["code"], "TIMEOUT")
        self.assertIsNone(data["state"])

    def test_project_discovery_and_explicit_arguments(self):
        with tempfile.TemporaryDirectory(prefix="proof-project-test-") as directory:
            root = Path(directory)
            (root / "theories").mkdir()
            source = root / "theories/Input.v"
            source.write_text("Goal True.\nexact I.\nQed.\n")
            project = root / "_CoqProject"
            project.write_text('-Q theories LocalTest\n-arg -w -arg -all\n')
            data = self.query(source, line=2, column=2)
            self.assertEqual(data["project"]["projectFile"], str(project))
            self.assertEqual(data["project"]["arguments"][:3], ["-Q", str(root / "theories"), "LocalTest"])
            data = self.query(source, line=2, column=2, extra=["--no-project", "--project-root", str(root), "--", "-Q", "theories", "LocalTest"])
            self.assertIsNone(data["project"]["projectFile"])
            self.assertEqual(data["project"]["arguments"], ["-Q", "theories", "LocalTest"])

    def test_queries_leave_no_language_server_startup_logs(self):
        with tempfile.TemporaryDirectory(prefix="proof-startup-log-") as directory:
            self.fixture("Identity.v", line=3, column=5,
                         env=dict(os.environ, TMPDIR=directory))
            self.assertEqual(list(Path(directory).glob("vsrocq_init_log.*")), [])

    def test_switch_mismatch_is_explicit(self):
        if not os.environ.get("OPAM_SWITCH_PREFIX"):
            self.skipTest("This test requires an opam-built binary running under opam exec.")
        with tempfile.TemporaryDirectory(prefix="proof-switch-test-") as directory:
            env = dict(os.environ, OPAM_SWITCH_PREFIX=directory)
            result = subprocess.run([str(BINARY), "--file", str(HERE / "fixtures/Identity.v"),
                                     "--line", "1", "--column", "1"],
                                    env=env, text=True, capture_output=True, timeout=90)
            self.assertEqual(result.returncode, 2, result.stderr + result.stdout)
            self.assertEqual(json.loads(result.stdout)["error"]["code"], "ENVIRONMENT_MISMATCH")

    def test_feedback_does_not_corrupt_stdout_json(self):
        data = self.temporary_query("Compute (1 + 2).\n", changes="prefix")
        self.assertEqual(data["sentence"]["text"], "Compute (1 + 2).")
        self.assertTrue(any("3" in message["message"] for message in data["diagnostics"]))


class CoqStoqTests(NativeCliTests):
    # Only the repository checks are collected for this class.
    def test_real_projects(self):
        if COQSTOQ_ROOT is None:
            self.skipTest("Pass --coqstoq-root to check existing CoqStoq repositories.")
        cases = [
            ("dblib/src/DeBruijn.v", "intros.", "lift_lift_reversed"),
            ("reglang/theories/misc.v", "split => [[A B]|->//].", "eqb_iff"),
            ("ext-lib/theories/Data/Monads/OptionMonad.v", "Global Instance Monad_option :", None),
        ]
        for relative, needle, expected in cases:
            with self.subTest(project=relative):
                source = COQSTOQ_ROOT / "test-repos" / relative
                original = source.read_bytes()
                text = source.read_text()
                offset = text.index(needle)
                line = text[:offset].count("\n") + 1
                column = offset - text.rfind("\n", 0, offset)
                data = self.query(source, line, column, "prefix")
                if expected is not None:
                    self.assertEqual(data["declaration"]["name"], expected)
                    self.assertTrue(data["state"]["proof"]["goals"])
                self.assertEqual(replay(data["changes"]), canonical_state(data["state"]))
                self.assertEqual(source.read_bytes(), original)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--coqstoq-root", type=Path)
    args = parser.parse_args()
    BINARY = args.binary.resolve()
    COQSTOQ_ROOT = args.coqstoq_root.resolve() if args.coqstoq_root else None
    suite = unittest.TestLoader().loadTestsFromTestCase(NativeCliTests)
    suite.addTest(CoqStoqTests("test_real_projects"))
    raise SystemExit(0 if unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful() else 1)
