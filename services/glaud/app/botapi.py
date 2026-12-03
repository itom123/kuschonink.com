"""Minimal Telegram Bot API client (stdlib only) for the Glaud app.

Never logs or includes the token or request bodies in exceptions.
"""
from __future__ import annotations

import json
import secrets
import urllib.error
import urllib.request


class BotApiError(Exception):
    """Bot API failure. `code` is the HTTP/Bot API error code (0 = network error)."""

    def __init__(self, code: int, description: str = '', retry_after: int | None = None):
        super().__init__(f'botapi-{code}')
        self.code = code
        self.description = (description or '')[:200]
        self.retry_after = retry_after

    @property
    def permanent(self) -> bool:
        """Retrying will not help (user blocked the bot, chat gone, bad request)."""
        return self.code in (400, 403, 404)


# Talk to the self-hosted server directly, never through an environment proxy.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class BotApi:
    def __init__(self, root: str, token: str, timeout: float = 30.0):
        self.root = root.rstrip('/')
        self._token = token
        self.timeout = timeout

    def _url(self, method: str) -> str:
        return f'{self.root}/bot{self._token}/{method}'

    def _request(self, method: str, body: bytes, content_type: str, timeout: float):
        req = urllib.request.Request(self._url(method), data=body, method='POST',
                                     headers={'Content-Type': content_type})
        try:
            with _OPENER.open(req, timeout=timeout) as r:
                raw = r.read()
        except urllib.error.HTTPError as e:
            raw = e.read()
            status = e.code
        except (urllib.error.URLError, OSError, TimeoutError, ValueError) as e:
            raise BotApiError(0, type(e).__name__) from None
        else:
            status = 200
        try:
            obj = json.loads(raw.decode('utf-8'))
        except (ValueError, UnicodeDecodeError):
            raise BotApiError(status if status != 200 else 0, 'bad-response') from None
        if not isinstance(obj, dict) or not obj.get('ok'):
            obj = obj if isinstance(obj, dict) else {}
            params = obj.get('parameters') or {}
            ra = params.get('retry_after') if isinstance(params, dict) else None
            raise BotApiError(int(obj.get('error_code') or status or 0), str(obj.get('description') or ''),
                              ra if isinstance(ra, int) else None)
        return obj.get('result')

    def call(self, method: str, params: dict | None = None, timeout: float | None = None):
        body = json.dumps(params or {}, ensure_ascii=False).encode('utf-8')
        return self._request(method, body, 'application/json', timeout or self.timeout)

    def get_updates(self, offset: int | None, timeout: int, allowed_updates=None) -> list:
        params: dict = {'timeout': int(timeout)}
        if offset is not None:
            params['offset'] = int(offset)
        if allowed_updates:
            params['allowed_updates'] = list(allowed_updates)
        res = self.call('getUpdates', params, timeout=timeout + 15)
        return res if isinstance(res, list) else []

    def send_message(self, chat_id: int, text: str, reply_markup: dict | None = None):
        params = {'chat_id': chat_id, 'text': text[:4096], 'disable_web_page_preview': True}
        if reply_markup:
            params['reply_markup'] = reply_markup
        return self.call('sendMessage', params)

    def send_document(self, chat_id: int, data: bytes, filename: str, caption: str | None = None,
                      reply_markup: dict | None = None, content_type: str = 'text/plain'):
        boundary = 'glaud' + secrets.token_hex(12)
        parts: list[bytes] = []

        def field(name: str, value: str):
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode() + value.encode('utf-8') + b'\r\n')

        field('chat_id', str(chat_id))
        if caption:
            field('caption', caption[:1024])
        if reply_markup:
            field('reply_markup', json.dumps(reply_markup, ensure_ascii=False))
        fn = ''.join(c for c in filename if c not in '"\r\n\\') or 'file'
        parts.append((f'--{boundary}\r\nContent-Disposition: form-data; name="document"; filename="{fn}"\r\n'
                      f'Content-Type: {content_type}\r\n\r\n').encode('utf-8') + data + b'\r\n')
        parts.append(f'--{boundary}--\r\n'.encode())
        return self._request('sendDocument', b''.join(parts), f'multipart/form-data; boundary={boundary}', 120)
