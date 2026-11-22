"""Declaration lookup distinguishes trusted prover results from project source matches."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

BINARY = None


class LookupTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "_CoqProject").write_text("-Q . LookupTest\n")
        self.subject = self.root / "Subject.v"
        self.subject.write_text(
            "Module First.\n"
            "Lemma same {n : nat} : n = n.\n"
            "Proof. (* proof with a period and a nested (* comment. *) *)\n"
            "  reflexivity.\n"
            "Qed.\n"
            "End First.\n"
            "Module Second.\n"
            "Lemma same (n : nat) : n = n. Proof. reflexivity. Qed.\n"
            "End Second.\n"
            "Import First Second.\n"
            "Definition value (n : nat) := S n.\n"
            "Lemma active (n : nat) : n = n.\n"
            "Proof.\n"
            "\n"
            "  fail \"Lookup must stop before executing the selected tactic\".\n"
            "Abort.\n"
        )

    def lookup(self, expected=0, line=15, column=3, **query):
        before = self.subject.read_bytes()
        run = subprocess.run(
            [str(BINARY), "--file", str(self.subject), "--line", str(line), "--column", str(column), "--lookup-stdin"],
            input=json.dumps(query), cwd=self.root, text=True, capture_output=True, timeout=30,
        )
        self.assertEqual(run.returncode, expected, run.stdout + run.stderr)
        self.assertEqual(self.subject.read_bytes(), before)
        return json.loads(run.stdout)

    def compile(self, file):
        command = ["rocq", "compile"] if shutil.which("rocq") else ["coqc"]
        run = subprocess.run([*command, "-Q", ".", "LookupTest", file.name],
                             cwd=self.root, capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)

    def test_batched_names_return_signatures_and_disambiguate_references(self):
        result = self.lookup(names=["same", "value", "absent"], module="LookupTest.Subject")
        self.assertEqual({match["name"] for match in result["matches"]},
                         {"LookupTest.Subject.First.same", "LookupTest.Subject.Second.same", "LookupTest.Subject.value"})
        first = next(match for match in result["matches"] if ".First." in match["name"])
        self.assertEqual(first["availability"], "available")
        self.assertEqual(first["reference"], "First.same")
        self.assertIn("Implicit arguments: n", first["arguments"])
        self.assertIn("n = n", first["signature"])
        self.assertIsNone(first["source"]["body"])
        self.assertNotIn("reflexivity", json.dumps(result))

    def test_current_goal_and_patterns_query_only_the_prefix(self):
        for query in ({"pattern": "(_ = _)"}, {"goal": True}):
            with self.subTest(query=query):
                matches = self.lookup(line=14, column=1, module="LookupTest.Subject.First", **query)["matches"]
                self.assertEqual([row["name"] for row in matches], ["LookupTest.Subject.First.same"])
        invalid = self.lookup(expected=2, pattern="(_ = _). Check nat.")
        self.assertEqual(invalid["error"]["code"], "LOOKUP_PATTERN")

    def test_source_expansion_is_explicit_and_bounded_to_one_declaration(self):
        result = self.lookup(names=["LookupTest.Subject.First.same"], view="proof")["matches"][0]["source"]
        self.assertEqual(result["range"]["start"]["line"], 2)
        self.assertEqual(result["body"]["range"]["start"]["line"], 3)
        self.assertTrue(result["body"]["text"].endswith("Qed."))
        self.assertNotIn("End First", result["body"]["text"])
        value = self.lookup(names=["LookupTest.Subject.value"], view="definition")["matches"][0]["source"]
        self.assertEqual(value["statement"], "Definition value (n : nat)")
        self.assertEqual(value["body"]["text"], ":= S n.")
        ambiguous = self.lookup(expected=2, names=["same"], view="proof")
        self.assertEqual(ambiguous["error"]["code"], "INVALID_LOOKUP")

    def test_project_finds_unloaded_compiled_and_source_only_declarations(self):
        dependency = self.root / "Dependency.v"
        dependency.write_text("Lemma identity (n : nat) : n = n. Proof. reflexivity. Qed.\n")
        self.compile(dependency)
        (self.root / "Unbuilt.v").write_text('Tactic Notation "local_fact" := reflexivity.\n'
                                            'Lemma fresh (n : nat) : n = n. Proof. reflexivity. Qed.\n')
        result = self.lookup(symbols=["nat"], scope="project", module="LookupTest")["matches"]
        rows = {row["name"]: row for row in result}
        self.assertEqual(rows["LookupTest.Dependency.identity"]["availability"], "requires-import")
        self.assertEqual(rows["LookupTest.Unbuilt.fresh"]["availability"], "source-only")
        self.assertIsNone(rows["LookupTest.Unbuilt.fresh"]["source"]["body"])
        body = self.lookup(names=["LookupTest.Unbuilt.local_fact"], view="definition", scope="project")["matches"][0]
        self.assertEqual(body["source"]["body"]["text"], ":= reflexivity.")
        dependency.write_text(dependency.read_text() + "(* changed after compilation *)\n")
        stale = self.lookup(names=["LookupTest.Dependency.identity"], scope="project")["matches"][0]
        self.assertEqual(stale["availability"], "source-only")

    def test_loaded_artifacts_preserve_signatures_without_source(self):
        dependency = self.root / "Dependency.v"
        dependency.write_text("Lemma identity (n : nat) : n = n. Proof. reflexivity. Qed.\n")
        self.compile(dependency)
        self.subject.write_text("From LookupTest Require Import Dependency.\nCheck identity.\n")
        dependency.write_text(dependency.read_text() + "(* changed after compilation *)\n")
        stale = self.lookup(line=2, column=1, names=["identity"])["matches"][0]
        self.assertFalse(stale["source"]["matchesArtifact"])
        self.assertIn("n = n", stale["signature"])
        dependency.unlink()
        binary_only = self.lookup(line=2, column=1, names=["LookupTest.Dependency.identity"], view="proof")["matches"][0]
        self.assertEqual(binary_only["availability"], "available")
        self.assertIsNone(binary_only["source"])
        self.assertIn("n = n", binary_only["signature"])

    def test_record_projection_points_to_its_field_declaration(self):
        self.subject.write_text(
            "Class Facts := {\n"
            "  first_fact : True;\n"
            "  second_fact : False -> False\n"
            "}.\n"
            "Check second_fact.\n"
        )
        result = self.lookup(line=5, column=1, names=["second_fact"])["matches"][0]
        self.assertEqual(result["source"]["kind"], "Field")
        self.assertEqual(result["source"]["range"]["start"]["line"], 3)
        self.assertEqual(result["source"]["statement"], "second_fact : False -> False")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True, type=Path)
    args, remaining = parser.parse_known_args()
    BINARY = args.binary.resolve()
    unittest.main(argv=[__file__, *remaining])
