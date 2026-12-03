"""Mock OpenAI-compatible /chat/completions server for tests (http.server in a thread).

    with MockLLM() as llm:
        base = llm.base            # http://127.0.0.1:<port>/v1
        llm.script = [500, 429]    # status codes for the next requests; then 200
        ...
        llm.requests               # [{'path', 'auth', 'body'}]

Stdlib only. The key used with it is a dummy; nothing here is secret.
"""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_REPLY = ('# Mock notes\n\n## Overview\n- Point one [00:01]\n- **Decision**: ship it\n\n'
                 '| Task | Owner |\n|---|---|\n| Write tests | SPEAKER_01 |\n\n'
                 '===SUMMARY===\nMock summary of the recording.')


class MockLLM:
    def __init__(self, reply=None):
        self.requests: list[dict] = []
        self.script: list[int] = []
        self.reply = reply or DEFAULT_REPLY       # str, or callable(body_dict) -> str
        self.raw_body: bytes | None = None        # when set, sent verbatim with status 200
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get('Content-Length') or 0)
                raw = self.rfile.read(length)
                try:
                    body = json.loads(raw.decode('utf-8'))
                except ValueError:
                    body = None
                outer.requests.append({'path': self.path, 'auth': self.headers.get('Authorization'), 'body': body})
                status = outer.script.pop(0) if outer.script else 200
                if status != 200:
                    payload = json.dumps({'error': {'message': 'mock failure', 'code': status}}).encode()
                elif outer.raw_body is not None:
                    payload = outer.raw_body
                else:
                    text = outer.reply(body) if callable(outer.reply) else outer.reply
                    payload = json.dumps({'id': 'mock', 'object': 'chat.completion', 'model': (body or {}).get('model'),
                                          'choices': [{'index': 0, 'finish_reason': 'stop',
                                                       'message': {'role': 'assistant', 'content': text}}]},
                                         ensure_ascii=False).encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                if status == 429:
                    self.send_header('Retry-After', '0')
                self.end_headers()
                self.wfile.write(payload)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.base = f'http://127.0.0.1:{self.server.server_address[1]}/v1'
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
