"""Bounded scheduling, isolated attempt paths, partial reports and cancellation without model calls."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import contextlib
import csv
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import HERE, load_config, write_json
import runner
import run as cli


def usage():
    keys = {"cache_hit_read_tokens": 2, "cache_miss_read_tokens": 3, "write_tokens": 4,
            "cache_creation_input_tokens": 0}
    return {"usage_complete": True, "totals": dict(keys), "reported_totals": dict(keys)}


class ParallelTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix='evaluation-parallel-')))
        self.stack.enter_context(patch.object(runner, 'REPO', self.root))
        self.stack.enter_context(patch.object(runner.os, 'getuid', return_value=1000))
        self.stack.enter_context(patch.dict('os.environ', {'DEEPSEEK_API_KEY': 'keyless-evaluation-fixture'}))
        self.stack.enter_context(patch.object(runner, 'docker', return_value=subprocess.CompletedProcess(
            [], 0, json.dumps([{'Id': 'sha256:fixture'}]), '')))
        self.stack.enter_context(patch.object(runner, 'image_file', side_effect=lambda config, name:
                                             '[]' if name == 'tools-template.json'
                                             else json.dumps({'native': 'native-fixture', 'tools': 'tools-fixture'})))
        self.config = load_config(HERE / 'config.example.json', {
            'ids': [11, 22], 'repeats': 2, 'jobs': 2, 'output': 'runs'})
        self.prepare_calls = []
        self.verify_calls = []
        owner = self

        class Dataset:
            def prepare(self, config, theorem_id, destination):
                owner.prepare_calls.append(theorem_id)
                (destination / 'workspace').mkdir(parents=True)
                (destination / 'workspace/Subject.v').write_text('pristine source')
                return {'id': theorem_id, 'compile_args': [], 'target': 'Subject.v'}

        self.stack.enter_context(patch.dict(runner.DATASETS, {'coqstoq': Dataset(), 'pvbench': Dataset()}))
        self.stack.enter_context(patch.object(runner, 'verify_job', side_effect=self.preflight))

    def preflight(self, config, inputs, workspace, result, mode, stop):
        self.verify_calls.append((config['image'], inputs, mode))
        (inputs / 'preflight.log').write_text('ready')
        return 0

    def result(self, config, inputs, metadata, attempt, variant, templates, probe=False, stop=None):
        attempt.mkdir(parents=True)
        shutil.copytree(inputs / 'workspace', attempt / 'workspace')
        (attempt / 'workspace/Subject.v').write_text(str(attempt))
        return {'id': metadata['id'], 'variant': variant, 'status': 'pass', 'agent_seconds': 10,
                'agent_timeout': False, 'attempt': str(attempt), 'usage': usage()}

    def saved_root(self):
        roots = list((self.root / 'runs').iterdir())
        self.assertEqual(len(roots), 1)
        return roots[0]

    def test_bounds_concurrency_prepares_once_and_keeps_complete_stats_and_paths(self):
        entered = threading.Event()
        release = threading.Event()
        stop = threading.Event()
        lock = threading.Lock()
        active = peak = 0
        started = []

        def attempt(*args, **kwargs):
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
                started.append(args[3])
                if len(started) == 2:
                    entered.set()
            try:
                if not release.wait(10):
                    raise RuntimeError('Test release barrier did not open')
                return self.result(*args, **kwargs)
            finally:
                with lock:
                    active -= 1

        with patch.object(runner, 'run_attempt', side_effect=attempt), ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(runner.run, self.config, stop=stop)
            try:
                self.assertTrue(entered.wait(10), 'Two attempts did not overlap')
                self.assertEqual(self.prepare_calls, [11, 22])
                self.assertEqual(len(self.verify_calls), 2)
                with lock:
                    self.assertEqual(len(started), 2)
                    self.assertEqual(peak, 2)
                release.set()
                root = pending.result(timeout=20)
            finally:
                release.set()
                if not pending.done():
                    stop.set()
        self.assertFalse(stop.is_set(), 'Successful evaluation must not cancel its caller')
        self.assertEqual(active, 0)
        self.assertEqual(peak, 2)
        self.assertEqual(len(started), 8)
        self.assertEqual(len(set(started)), 8)
        self.assertTrue(all(image == 'sha256:fixture' for image, _, _ in self.verify_calls))
        records = [json.loads(path.read_text()) for path in root.glob('*/*/*/result.json')]
        self.assertEqual(len(records), 8)
        for inputs in (root / 'inputs').iterdir():
            self.assertEqual((inputs / 'workspace/Subject.v').read_text(), 'pristine source')
        summary = json.loads((root / 'summary.json').read_text())
        self.assertEqual(len(summary), 4)
        for row in summary:
            self.assertEqual((row['attempts'], row['successes'], row['success_rate']), (2, 2, 1.0))
            self.assertEqual(row['reported_api_totals']['write_tokens'], 8)

    def test_out_of_order_completion_publishes_incrementally_from_one_thread_in_request_order(self):
        self.config.update(ids=[11], repeats=1)
        tools_reported = threading.Event()
        release_native = threading.Event()
        stop = threading.Event()
        writers = set()
        original = runner.report

        def attempt(*args, **kwargs):
            if args[4] == 'native' and not release_native.wait(10):
                raise RuntimeError('Native release barrier did not open')
            return self.result(*args, **kwargs)

        def report(root, records):
            writers.add(threading.get_ident())
            original(root, records)
            if [record['variant'] for record in records] == ['tools']:
                tools_reported.set()

        with patch.object(runner, 'run_attempt', side_effect=attempt), patch.object(runner, 'report', side_effect=report), \
                ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(runner.run, self.config, stop=stop)
            try:
                self.assertTrue(tools_reported.wait(10), 'Completed tools result was held behind native')
                with (self.saved_root() / 'attempts.csv').open() as handle:
                    self.assertEqual([row['variant'] for row in csv.DictReader(handle)], ['tools'])
                release_native.set()
                root = pending.result(timeout=20)
            finally:
                release_native.set()
                if not pending.done():
                    stop.set()
        with (root / 'attempts.csv').open() as handle:
            self.assertEqual([row['variant'] for row in csv.DictReader(handle)], ['native', 'tools'])
        self.assertEqual(len(writers), 1)

    def test_one_job_preserves_attempt_order_and_supports_pvbench_paths(self):
        self.config.update(dataset='pvbench', cases=['Algorithms/first', 'Data_structures/second'], jobs=1)
        started = []

        def attempt(*args, **kwargs):
            started.append((args[2]['id'], args[4], args[3].name))
            return self.result(*args, **kwargs)

        with patch.object(runner, 'run_attempt', side_effect=attempt):
            root = runner.run(self.config)
        expected = [(case, variant, f'{repeat:03d}') for case in self.config['cases']
                    for repeat in (1, 2) for variant in ('native', 'tools')]
        self.assertEqual(started, expected)
        self.assertEqual(len(list(root.glob('*/*/*/*/result.json'))), 8)

    def test_preflight_failure_starts_no_agents(self):
        with patch.object(runner, 'verify_job', return_value=1), patch.object(runner, 'run_attempt') as attempt:
            with self.assertRaisesRegex(RuntimeError, 'Compiler preflight failed'):
                runner.run(self.config)
        attempt.assert_not_called()

    def test_lookup_arms_share_preflight_and_change_only_the_tool_mask(self):
        self.config.update(dataset='pvbench', cases=['Algorithms/first', 'Data_structures/second'],
                           variants=['tools'], jobs=1)
        started = []
        overlays = {}

        def attempt(config, inputs, metadata, path, profile, templates, **kwargs):
            enabled = config['lookup_trial_enabled']
            self.assertEqual(profile, 'tools')
            self.assertEqual(config['image'], 'sha256:fixture')
            self.assertEqual((inputs / 'workspace/Subject.v').read_text(), 'pristine source')
            started.append((metadata['id'], path.name, enabled))
            overlays[enabled] = runner.patch(config, profile, templates, metadata['compile_args'])
            return self.result(config, inputs, metadata, path, profile, templates, **kwargs)

        with patch.object(runner, 'run_attempt', side_effect=attempt):
            root = runner.run(self.config, lookup_ab=True)
        self.assertEqual(self.prepare_calls, self.config['cases'])
        first, second = self.config['cases']
        self.assertEqual(started, [
            (first, '001', False), (first, '001', True), (second, '001', True), (second, '001', False),
            (first, '002', True), (first, '002', False), (second, '002', False), (second, '002', True),
        ])
        with (root / 'attempts.csv').open() as handle:
            self.assertEqual({row['variant'] for row in csv.DictReader(handle)}, set(runner.LOOKUP_ARMS))
        self.assertEqual(overlays[False][:-1], overlays[True][:-1])
        self.assertEqual(overlays[False][-1]['insert'][0]['config'], {'enabled': False})
        self.assertEqual(overlays[True][-1]['insert'][0]['config'], {'enabled': True})

    def test_rocq_description_arms_share_runtime_and_change_only_the_wording(self):
        descriptions = {'description-old': {'description': 'Old wording'},
                        'description-new': {'description': 'New wording'}}
        cases = ['Algorithms/example']
        self.config.update(dataset='pvbench', cases=cases, variants=['tools'], jobs=1,
                           rocq_try_descriptions=descriptions)
        order = []
        overlays = {}

        def attempt(config, inputs, metadata, path, profile, templates, **kwargs):
            arm = path.parent.name
            order.append(arm)
            self.assertEqual(profile, 'tools')
            self.assertEqual(config['image'], 'sha256:fixture')
            overlays[arm] = runner.patch(config, profile, templates, metadata['compile_args'])
            return self.result(config, inputs, metadata, path, profile, templates, **kwargs)

        with patch.object(runner, 'run_attempt', side_effect=attempt):
            root = runner.run(self.config, same_runtime=True)
        old, new = descriptions
        self.assertEqual(self.prepare_calls, cases)
        self.assertEqual(order, [old, new, new, old])
        self.assertEqual(overlays[old][:-1], overlays[new][:-1])
        for arm, expected in descriptions.items():
            entry = overlays[arm][-1]['insert'][0]
            self.assertEqual(entry['name'], '/opt/evaluation/rocq-try-description.mjs')
            self.assertEqual(entry['config'], expected)
            self.assertTrue((root / cases[0] / arm / '002/result.json').is_file())

    def test_early_attempt_failure_does_not_lose_other_results_or_invent_usage(self):
        self.config.update(ids=[11], repeats=2)
        calls = []

        def attempt(*args, **kwargs):
            calls.append(args[3])
            if args[4] == 'native' and args[3].name == '001':
                raise OSError('profile export failed')
            return self.result(*args, **kwargs)

        with patch.object(runner, 'run_attempt', side_effect=attempt), self.assertRaisesRegex(RuntimeError, 'errors occurred'):
            runner.run(self.config)
        root = self.saved_root()
        self.assertEqual(len(calls), 4)
        failed = json.loads((root / '11/native/001/result.json').read_text())
        self.assertEqual(failed['status'], 'error')
        self.assertFalse(failed['usage']['usage_complete'])
        self.assertIsNone(failed['usage']['totals']['write_tokens'])
        self.assertEqual(len(list(root.glob('*/*/*/result.json'))), 4)
        self.assertEqual(sum(row['attempts'] for row in json.loads((root / 'summary.json').read_text())), 4)

    def test_cancellation_stops_admission_joins_workers_and_keeps_cancelled_results(self):
        stop = threading.Event()
        both_started = threading.Event()
        lock = threading.Lock()
        started = []
        cleaned = []

        def attempt(*args, **kwargs):
            with lock:
                started.append(args[3])
                if len(started) == 2:
                    both_started.set()
            try:
                if not kwargs['stop'].wait(10):
                    raise RuntimeError('Cancellation did not reach attempt')
                result = self.result(*args, **kwargs)
                result['status'] = 'cancelled'
                return result
            finally:
                with lock:
                    cleaned.append(args[3])

        with patch.object(runner, 'run_attempt', side_effect=attempt), ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(runner.run, self.config, stop=stop)
            try:
                self.assertTrue(both_started.wait(10))
                stop.set()
                with self.assertRaises(runner.EvaluationCancelled):
                    pending.result(timeout=20)
            finally:
                stop.set()
        self.assertEqual(len(started), 2)
        self.assertCountEqual(cleaned, started)
        summary = json.loads((self.saved_root() / 'summary.json').read_text())
        self.assertEqual(sum(row['attempts'] for row in summary), 2)
        self.assertEqual(sum(row['cancelled'] for row in summary), 2)
        self.assertEqual(sum(row['errors'] for row in summary), 0)

    def test_keyboard_interrupt_cancels_and_joins_active_workers(self):
        ready = threading.Barrier(3, timeout=10)
        stop = threading.Event()
        finished = []

        def attempt(*args, **kwargs):
            ready.wait()
            if not stop.wait(10):
                raise RuntimeError('Interruption did not stop worker')
            finished.append(args[3])
            raise runner.EvaluationCancelled('interrupted')

        def interrupt(*args, **kwargs):
            ready.wait()
            raise KeyboardInterrupt()

        with patch.object(runner, 'run_attempt', side_effect=attempt), patch.object(runner, 'wait', side_effect=interrupt), \
                self.assertRaises(KeyboardInterrupt):
            runner.run(self.config, stop=stop)
        self.assertEqual(len(finished), 2)
        records = list(self.saved_root().glob('*/*/*/result.json'))
        self.assertEqual(len(records), 2)
        self.assertTrue(all(json.loads(path.read_text())['status'] == 'cancelled' for path in records))

    def test_jobs_configuration_is_validated_and_cli_overrides_it(self):
        path = self.root / 'config.json'
        for value in (0, -1, True, 1.5, '2'):
            path.write_text(json.dumps({'jobs': value}))
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, 'jobs'):
                load_config(path)
        path.write_text('{}')
        self.assertEqual(load_config(path)['jobs'], 1)
        with patch.object(sys, 'argv', ['run.py', 'run', '--config', str(path), '--jobs', '3']), \
                patch.object(runner, 'run') as invoke:
            cli.main()
        self.assertEqual(invoke.call_args.args[0]['jobs'], 3)

    def test_waiting_on_owned_processes_honors_exit_watchdog_and_cancellation(self):
        process = subprocess.Popen([sys.executable, '-c', 'import sys; sys.stdin.read()'], stdin=subprocess.PIPE)
        try:
            with self.assertRaises(subprocess.TimeoutExpired):
                runner.wait_process(process, 0.02, threading.Event())
            stop = threading.Event()
            stop.set()
            with self.assertRaises(runner.EvaluationCancelled):
                runner.wait_process(process, 10, stop)
        finally:
            process.terminate()
            process.wait(timeout=10)
            process.stdin.close()
        process = subprocess.Popen([sys.executable, '-c', 'pass'])
        try:
            self.assertEqual(runner.wait_process(process, 10, None), 0)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=10)


if __name__ == '__main__':
    unittest.main()
