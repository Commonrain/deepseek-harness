#!/usr/bin/env python3
"""Offline real-CLI smoke of fresh search context, server-managed output budgets, and child-history compaction."""
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, '/opt/evaluation')
sys.path.insert(0, str(Path(__file__).resolve().parent))
from relay import RelayServer
from patches import patch
from smoke_recovery import running


def inside():
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        source = root / 'fixture.v'
        source.write_text('\n'.join(hashlib.sha512(str(i).encode()).hexdigest() for i in range(250)) + '\n')
        state = {'parent': 0, 'child': 0, 'summaries': 0}
        sentinel = 'PARENT_HISTORY_MUST_NOT_BE_INHERITED'

        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                parent = payload['model'] == 'deepseek-flash'
                if parent:
                    state['parent'] += 1
                    content = ({'type': 'tool_use', 'id': 'search_call', 'name': 'proof_search',
                        'input': {'prompt': f'Read {source} and report whether a reusable lemma exists.'}}
                        if state['parent'] == 1 else {'type': 'text', 'text': 'search context smoke passed'})
                    events = [dict(type='message_start', message={'id': 'test', 'type': 'message', 'role': 'assistant',
                        'model': 'deepseek-flash', 'content': [], 'stop_reason': None, 'stop_sequence': None,
                        'usage': {'input_tokens': 100, 'cache_read_input_tokens': 0, 'output_tokens': 0}}),
                        dict(type='content_block_start', index=0, content_block=content),
                        dict(type='content_block_stop', index=0),
                        dict(type='message_delta', delta={'stop_reason': 'tool_use' if state['parent'] == 1 else 'end_turn'},
                             usage={'output_tokens': 20}), dict(type='message_stop')]
                    body = ''.join('event: '+e['type']+'\ndata: '+json.dumps(e)+'\n\n' for e in events).encode()
                else:
                    # Compaction retains the tool prefix and appends its summarization instruction.
                    names = {t.get('function', {}).get('name') for t in payload.get('tools', [])}
                    if 'acting as a compaction engine' in str(payload['messages'][-1].get('content')):
                        state['summaries'] += 1
                        delta = {'content': 'Search checkpoint: fixture.v was read. No mathematical declarations were found. Submit a no-match report.'}
                        reason = 'stop'
                    else:
                        state['child'] += 1
                        state[f'child_{state["child"]}_chars'] = len(json.dumps(payload['messages']))
                        state[f'child_{state["child"]}_tool_tail'] = [str(m.get('content'))[:150] for m in payload['messages'] if m['role'] == 'tool'][-1:]
                        budget = payload.get('max_tokens', payload.get('max_completion_tokens'))
                        assert budget is None, budget
                        state['output_budget'] = 'server managed'
                        assert sentinel not in json.dumps(payload), 'Parent history leaked into fresh search'
                        assert names <= {'read', 'grep', 'glob', 'structured_output'}, names
                        if state['child'] == 1:
                            name, arguments = 'read', {'file_path': str(source)}
                        else:
                            name, arguments = 'structured_output', {'outcome': 'no-match', 'summary': 'No mathematical declaration in fixture.',
                                'searched': [str(source)], 'hits': []}
                        delta = {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': f'child_{state["child"]}',
                            'type': 'function', 'function': {'name': name, 'arguments': json.dumps(arguments)}}]}
                        reason = 'tool_calls'
                    frames = [{'id': 'chat_test', 'object': 'chat.completion.chunk', 'created': 0, 'model': payload['model'],
                               'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]},
                              {'id': 'chat_test', 'object': 'chat.completion.chunk', 'created': 0, 'model': payload['model'],
                               'choices': [{'index': 0, 'delta': {}, 'finish_reason': reason}],
                               'usage': {'prompt_tokens': 1000, 'completion_tokens': 20, 'total_tokens': 1020}}]
                    body = (''.join('data: '+json.dumps(f)+'\n\n' for f in frames)+'data: [DONE]\n\n').encode()
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        with running(ThreadingHTTPServer(('127.0.0.1', 0), Upstream)) as upstream:
            config = json.loads(Path(__file__).with_name('config.example.json').read_text())
            config['enable_proof_search'] = True
            logs = root / 'api'
            logs.mkdir()
            settings = {'token': 'offline', 'variant': 'tools', 'model': config['model'], 'local_model': config['local_model'], 'local_server_output_budget': True,
                        'api_key': 'unused', 'local_key': 'unused', 'api_url': f'http://127.0.0.1:{upstream.server_port}',
                        'local_url': f'http://127.0.0.1:{upstream.server_port}/v1'}
            with running(RelayServer(('127.0.0.1', 0), settings, logs)) as relay:
                rows = patch(config, 'tools', json.loads(Path('/opt/evaluation/tools-template.json').read_text()), [])
                for row in rows:
                    if row.get('id') == 'llm-deepseek': row['config']['baseURL'] = f'http://127.0.0.1:{relay.server_port}/api'
                    if row.get('id') == 'llm-pi-ai': row['config']['providers']['strata']['baseURL'] = f'http://127.0.0.1:{relay.server_port}/local/v1'
                # A small test threshold forces compaction with a small fixture; deployment retains DSH defaults.
                rows += [{'id': 'tool-result-pruner', 'disabled': True},
                         {'id': 'compaction-basic', 'config': {'modelPolicies': [{
                             'provider': 'strata', 'model': config['local_model'], 'thresholdRatio': 0.015,
                             'retainTokens': 256, 'maxTokens': 512}]}}]
                overlay = root / 'patch.json'
                overlay.write_text(json.dumps(rows))
                home = root / 'home'
                shutil.copytree('/opt/tools-home', home)
                env = {**os.environ, 'HOME': str(home), 'DSH_HOME': str(home), 'DSH_TELEMETRY_DISABLED': '1',
                       'DEEPSEEK_API_KEY': 'offline', 'STRATA_API_KEY': 'offline'}
                result = subprocess.run(['node', '/opt/project/apps/cli/lib/bin.js', '--profile', 'headless',
                    '--patch', str(overlay), '--json', '--permission-mode', 'danger-full-access', '--approval-policy', 'never'],
                    input=(sentinel+' prior parent context.\n')*100 + 'Use proof_search to find a lemma.',
                    text=True, capture_output=True, cwd=root, env=env, timeout=90)
                assert result.returncode == 0, result.stderr[-3000:]
                assert 'search context smoke passed' in result.stdout, result.stdout[-5000:]
                assert state['child'] == 2 and state['summaries'] >= 1, (state, result.stderr[-3000:])
        print('tools: fresh child excludes parent history; search lets server allocate output budget; child compaction ran through local model', state)


if __name__ == '__main__':
    if '--inside' in sys.argv:
        inside()
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument('--image', default='dsh-coqstoq:local')
        args = parser.parse_args()
        evaluation = Path(__file__).resolve().parents[1]
        mounts = []
        for source in (Path(__file__).resolve(), Path(__file__).with_name('smoke_recovery.py'),
                       evaluation / 'patches.py', evaluation / 'config.example.json'):
            mounts += ['--mount', f'type=bind,source={source},target=/test/{source.name},readonly']
        raise SystemExit(subprocess.call(['docker', 'run', '--rm', '--network', 'none', '--cap-drop', 'ALL',
            '--read-only', '--tmpfs', '/tmp:exec,nosuid,mode=1777,size=256m', '--user', f'{os.getuid()}:{os.getgid()}',
            *mounts, '--entrypoint', 'python3', args.image, '/test/smoke_search_context.py', '--inside']))
