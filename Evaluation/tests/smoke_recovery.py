#!/usr/bin/env python3
"""Offline container smoke: both installed CLIs retry a truncated step without executing partial tools."""
from __future__ import annotations

import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, '/opt/evaluation')
from relay import RelayServer
from telemetry import summarize
sys.path.insert(0, str(Path(__file__).resolve().parent))
from patches import patch


@contextlib.contextmanager
def running(server):
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def check(variant, directory):
    marker = directory / 'partial-tool-ran'

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            self.server.advertised.append({tool['name'] for tool in payload.get('tools', [])})
            self.server.requests += 1
            start = {'type': 'message_start', 'message': {'id': 'msg_test', 'type': 'message',
                'role': 'assistant', 'model': 'deepseek-flash', 'content': [], 'stop_reason': None,
                'stop_sequence': None, 'usage': {'input_tokens': 7, 'cache_read_input_tokens': 13, 'output_tokens': 0}}}
            if self.server.requests == 1:
                events = [start, {'type': 'content_block_start', 'index': 0, 'content_block': {
                    'type': 'tool_use', 'id': 'call_partial', 'name': 'bash', 'input': {}}},
                    {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'input_json_delta',
                        'partial_json': json.dumps({'command': f'touch {marker}'})}}]
            else:
                events = [start, {'type': 'content_block_start', 'index': 0,
                    'content_block': {'type': 'text', 'text': ''}},
                    {'type': 'content_block_delta', 'index': 0,
                     'delta': {'type': 'text_delta', 'text': 'recovered successfully'}},
                    {'type': 'content_block_stop', 'index': 0},
                    {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn', 'stop_sequence': None},
                     'usage': {'output_tokens': 3}}, {'type': 'message_stop'}]
            body = ''.join('event: ' + e['type'] + '\ndata: ' + json.dumps(e) + '\n\n' for e in events).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            if self.server.requests == 1:
                self.send_header('Transfer-Encoding', 'chunked')
            else:
                self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(f'{len(body):x}\r\n'.encode() + body + b'\r\n' if self.server.requests == 1 else body)
            self.wfile.flush()
            self.close_connection = True

    logs = directory / 'api'
    logs.mkdir()
    with running(ThreadingHTTPServer(('127.0.0.1', 0), Upstream)) as upstream:
        upstream.requests = 0
        upstream.advertised = []
        settings = {'token': 'offline-test', 'variant': variant, 'model': 'deepseek-flash', 'enabled_routes': ['api'],
                    'local_model': 'unused', 'api_url': f'http://127.0.0.1:{upstream.server_port}', 'api_key': 'unused'}
        with running(RelayServer(('127.0.0.1', 0), settings, logs)) as relay:
            config = json.loads(Path(__file__).with_name('config.example.json').read_text())
            rows = patch(config, variant, [], [])
            next(r for r in rows if r.get('id') == 'llm-deepseek')['config']['baseURL'] = f'http://127.0.0.1:{relay.server_port}/api'
            overlay = directory / 'patch.json'
            overlay.write_text(json.dumps(rows))
            home = directory / 'home'
            shutil.copytree(f'/opt/{variant}-home', home)
            env = {**os.environ, 'HOME': str(home), 'DSH_HOME': str(home),
                   'DEEPSEEK_API_KEY': 'offline-test', 'DSH_TELEMETRY_DISABLED': '1',
                   'DEEPSEEK_BASE_URL': f'http://127.0.0.1:{relay.server_port}/api'}
            binary = '/opt/native/node_modules/@deepseek-ai/dsh/lib/bin.js' if variant == 'native' else '/opt/project/apps/cli/lib/bin.js'
            result = subprocess.run(['node', binary, '--profile', 'headless', '--patch', str(overlay), '--json'],
                input='Say recovered successfully.', text=True, capture_output=True, cwd=directory, env=env, timeout=90)
            (directory / 'events.jsonl').write_text(result.stdout)
            (directory / 'stderr.log').write_text(result.stderr)
            assert result.returncode == 0, result.stderr[-3000:]
            assert 'recovered successfully' in result.stdout, result.stdout[-2000:]
            assert upstream.requests == 2, upstream.requests
            assert all('proof_search' not in names for names in upstream.advertised), upstream.advertised
            if variant == 'tools':
                assert all('rocq_try' in names for names in upstream.advertised), upstream.advertised
    assert not marker.exists(), 'A partial failed-step tool was executed'
    usage = summarize(logs / 'calls.jsonl')
    assert usage['failed_requests'] == 1 and not usage['usage_complete'], usage
    assert usage['totals']['write_tokens'] is None, usage
    print(f'{variant}: truncated step recovered; partial tool not executed; usage marked incomplete', flush=True)


if __name__ == '__main__':
    if '--inside' not in sys.argv:
        import argparse
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument('--image', default='dsh-coqstoq:local')
        args = parser.parse_args()
        evaluation = Path(__file__).resolve().parents[1]
        mounts = []
        for source, target in ((Path(__file__).resolve(), 'smoke_recovery.py'),
                               (evaluation / 'patches.py', 'patches.py'),
                               (evaluation / 'config.example.json', 'config.example.json')):
            mounts.extend(['--mount', f'type=bind,source={source},target=/test/{target},readonly'])
        raise SystemExit(subprocess.call(['docker', 'run', '--rm', '--network', 'none', '--cap-drop', 'ALL',
            '--read-only', '--tmpfs', '/tmp:exec,nosuid,mode=1777,size=256m',
            '--user', f'{os.getuid()}:{os.getgid()}', *mounts, '--entrypoint', 'python3',
            args.image, '/test/smoke_recovery.py', '--inside']))
    with tempfile.TemporaryDirectory() as temporary:
        for variant in ('native', 'tools'):
            directory = Path(temporary) / variant
            directory.mkdir()
            check(variant, directory)
