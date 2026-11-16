"""Reusable prefixes preserve real environments and isolate candidate mutation and failure."""
import argparse
import json
import os
from pathlib import Path
import selectors
import subprocess
import tempfile
import unittest

BINARY = None


class PrefixCacheTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.path = self.root / 'Subject.v'
        self.path.write_text('Goal forall P : Prop, P -> P.\nProof.\nexact 0.\nQed.\n')
        self.workers = []
        self.addCleanup(self.close_workers)

    def close_workers(self):
        for worker in self.workers:
            worker.stdin.close()
            try:
                worker.wait(timeout=10)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait()
            worker.stdout.close()
            worker.stderr.close()

    def receive(self, worker):
        with selectors.DefaultSelector() as selector:
            selector.register(worker.stdout, selectors.EVENT_READ)
            self.assertTrue(selector.select(90), 'Native cache did not answer')
        text = worker.stdout.readline()
        self.assertTrue(text, f'Native cache exited: {worker.poll()}')
        return json.loads(text)

    def start(self, line=3, extra=(), env=None):
        worker = subprocess.Popen([str(BINARY), '--file', str(self.path), '--line', str(line), '--column', '1',
                                   '--try-stdin', '--cache-worker', *extra], cwd=self.root,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        self.workers.append(worker)
        self.assertEqual(self.receive(worker)['operation'], 'cache-ready')
        return worker

    def request(self, worker, code):
        worker.stdin.write(json.dumps({'code': code}) + '\n')
        worker.stdin.flush()
        return self.receive(worker)

    def test_hit_is_identical_to_cold_and_rejected_candidates_do_not_mutate_parent(self):
        worker = self.start()
        failed = self.request(worker, 'intros P HP. exact 0.')
        self.assertEqual(failed['exitCode'], 3)
        self.assertEqual(failed['result']['cache'], 'miss')
        warm = self.request(worker, 'intros P HP. exact HP. Qed.')
        self.assertEqual(warm['result']['cache'], 'hit')
        cold = self.request(self.start(), 'intros P HP. exact HP. Qed.')
        for field in ('initialState', 'state', 'lastSuccessfulState', 'changes', 'anchor', 'candidateStart'):
            self.assertEqual(warm['result'][field], cold['result'][field])
        self.assertIn('exact 0.', self.path.read_text())

    def test_candidate_definition_and_cwd_are_isolated(self):
        (self.root / 'sub').mkdir()
        worker = self.start()
        for _ in range(2):
            response = self.request(worker, 'Cd "sub". intros P HP. exact HP. Qed. Definition fresh := 0.')
            self.assertEqual(response['exitCode'], 0)
        self.assertEqual(response['result']['cache'], 'hit')

    def test_source_and_project_edits_invalidate_before_candidate_execution(self):
        for kind in ('source', 'options', 'comments', 'new_project'):
            with self.subTest(kind=kind):
                project = self.root / '_CoqProject'
                project.unlink(missing_ok=True)
                if kind != 'new_project':
                    project.write_text('-Q . CacheTest\n')
                worker = self.start()
                self.assertEqual(self.request(worker, 'idtac.')['result']['cache'], 'miss')
                if kind == 'source':
                    self.path.write_text(self.path.read_text() + '\n')
                else:
                    project.write_text('-Q . Changed\n' if kind == 'options' else '-Q . CacheTest\n# edited\n')
                stale = self.request(worker, 'idtac "MUST_NOT_RUN".')
                self.assertEqual(stale['result']['error']['code'], 'CACHE_STALE')
                self.assertIsNone(stale['result']['state'])

    def test_rebuilt_import_invalidates(self):
        dependency = self.root / 'Dependency.v'
        dependency.write_text('Definition value := 0.\n')
        compiler = [str(Path(os.environ['OPAM_SWITCH_PREFIX']) / 'bin/rocq'), 'compile'] if (Path(os.environ['OPAM_SWITCH_PREFIX']) / 'bin/rocq').exists() else ['coqc']
        subprocess.run([*compiler, '-Q', '.', 'CacheTest', str(dependency)], cwd=self.root, check=True, capture_output=True)
        (self.root / '_CoqProject').write_text('-Q . CacheTest\n')
        self.path.write_text('From CacheTest Require Import Dependency.\nGoal value = 0.\nProof.\nexact 0.\nQed.\n')
        worker = self.start(line=4)
        self.assertEqual(self.request(worker, 'reflexivity.')['exitCode'], 0)
        artifact = dependency.with_suffix('.vo')
        data = artifact.read_bytes()
        artifact.write_bytes(data)
        self.assertEqual(self.request(worker, 'idtac.')['result']['error']['code'], 'CACHE_STALE')

    def test_loaded_plugin_files_invalidate_for_findlib_declarations_and_separators(self):
        # Keep the plugins outside Coq's project paths so directory changes cannot mask missing file stamps.
        with tempfile.TemporaryDirectory(prefix='rocq-findlib-') as temporary:
            packages = Path(temporary)
            package = packages / 'cache-fixture'
            package.mkdir()
            for module in ('first', 'second'):
                (package / f'{module}.ml').write_text('let value = 1\n')
                for arguments in (['-c', f'{module}.ml'], ['-a', '-o', f'{module}.cmxa', f'{module}.cmx'],
                                  ['-shared', '-o', f'{module}.cmxs', f'{module}.cmx']):
                    subprocess.run(['ocamlopt', *arguments], cwd=package, check=True, capture_output=True, timeout=90)
            env = os.environ.copy()
            env['OCAMLPATH'] = str(packages) + (os.pathsep + env['OCAMLPATH'] if env.get('OCAMLPATH') else '')
            self.path.write_text('Declare ML Module "cache-fixture.plugin".\nGoal True.\nProof.\nexact 0.\n')
            declarations = (
                ('plugin', 'plugin(native)', 'first.cmxs', ['first']),
                ('archive_fallback', 'archive(native,plugin)', 'first.cmxs', ['first']),
                ('separators', 'plugin(native)', 'first.cmxs \t,\n\r second.cmxs', ['first', 'second']),
                ('fallback_separators', 'archive(native,plugin)', 'first.cmxs \t,\n\r second.cmxs', ['first', 'second']),
            )
            for name, field, files, modules in declarations:
                for module in modules:
                    with self.subTest(declaration=name, module=module):
                        (package / 'META').write_text('version="1"\npackage "plugin" (\n requires=""\n'
                                                     ' archive(native)="first.cmxa second.cmxa"\n'
                                                     f' {field}="{files}"\n)\n')
                        worker = self.start(line=4, env=env)
                        first = self.request(worker, 'exact I.')
                        self.assertEqual(first['exitCode'], 0, first)
                        self.assertEqual(first['result']['cache'], 'miss', first)
                        self.assertEqual(self.request(worker, 'exact I.')['result']['cache'], 'hit')
                        directory_before = package.stat()
                        artifact = package / f'{module}.cmxs'
                        before = artifact.stat()
                        artifact.write_bytes(artifact.read_bytes())
                        os.utime(artifact, ns=(before.st_atime_ns, before.st_mtime_ns + 2_000_000_000))
                        self.assertEqual(before.st_ino, artifact.stat().st_ino)
                        self.assertEqual(directory_before.st_mtime_ns, package.stat().st_mtime_ns)
                        stale = self.request(worker, 'idtac "MUST_NOT_RUN".')
                        self.assertEqual(stale['result'].get('error', {}).get('code'), 'CACHE_STALE', stale)
                        self.assertIsNone(stale['result']['state'])

    def test_local_notation_scope_and_tactic_survive_hits(self):
        self.path.write_text('From Coq Require Import ZArith Lia.\nSection S.\nVariable x : Z.\n'
                             'Local Open Scope Z_scope.\nLocal Notation "\'dbl\'" := (x+x).\n'
                             'Local Ltac finish := lia.\nGoal dbl = 2*x.\nProof.\nexact 0.\n')
        worker = self.start(line=9)
        for expected in ('miss', 'hit'):
            response = self.request(worker, 'finish. Qed.')
            self.assertEqual(response['exitCode'], 0, response)
            self.assertEqual(response['result']['cache'], expected)

    def test_load_prefix_bypasses_cache_and_prefix_failure_never_runs_candidate(self):
        (self.root / 'Loaded.v').write_text('Definition loaded := 0.\n')
        self.path.write_text('Load "Loaded.v".\nGoal True.\nProof.\nexact 0.\n')
        response = self.request(self.start(line=4), 'exact I.')
        self.assertEqual(response['result']['cache'], 'bypass')
        self.assertEqual(response['exitCode'], 0)
        self.path.write_text('Goal True.\nProof.\nexact 0.\nQed.\n')
        response = self.request(self.start(line=4), 'idtac "MUST_NOT_RUN".')
        self.assertEqual(response['result']['error']['phase'], 'prefix')
        self.assertEqual(response['result']['changes'], [])

    def test_candidate_timeout_does_not_destroy_the_prefix(self):
        worker = self.start(extra=('--timeout', '1'))
        timeout = self.request(worker, 'do 100000000 idtac.')
        self.assertEqual(timeout['result']['error']['code'], 'TIMEOUT')
        response = self.request(worker, 'intros P HP. exact HP.')
        self.assertEqual(response['exitCode'], 0)
        self.assertEqual(response['result']['cache'], 'hit')

    def test_malformed_or_oversized_frames_fail_visibly(self):
        for request, expected, limit in (('bad', 'CACHE_PROTOCOL', 100), ('x'*101, 'INPUT_LIMIT', 100),
                                          ('{"code":" "}', 'INVALID_ARGUMENTS', 100)):
            worker = self.start(extra=('--max-frame-bytes', str(limit)))
            worker.stdin.write(request + '\n')
            worker.stdin.flush()
            self.assertEqual(self.receive(worker)['result']['error']['code'], expected)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True, type=Path)
    args, remaining = parser.parse_known_args()
    BINARY = args.binary.resolve()
    unittest.main(argv=[__file__, *remaining])
