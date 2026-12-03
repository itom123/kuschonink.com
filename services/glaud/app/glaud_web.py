"""Browser sign-in and bounded, resumable uploads. Shares the bot's access list and queue."""
from __future__ import annotations

import hashlib
import os
import re
import secrets
import shutil
import threading
import time
from http.cookies import SimpleCookie

import glaud_common as gc
from glaud_members import verify_email_proof
from glaud_retention import check_storage

SESSION_COOKIE = '__Secure-glaud_session'
PENDING_COOKIE = '__Secure-glaud_pending'
LOGIN_TTL = 600
SESSION_TTL = 7 * 86400
UPLOAD_TTL = 86400
CHUNK_SIZE = 4 * 1024 * 1024
ID = re.compile(r'^[a-f0-9]{32}$')
SECRET = re.compile(r'^[a-f0-9]{64}$')
ORIGINS = frozenset(('https://kuschonink.com', 'https://www.kuschonink.com', 'https://connect.getag.org'))


class WebError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


def cookie(name, value, age):
    return f'{name}={value}; Path=/glaud/; Max-Age={age}; Secure; HttpOnly; SameSite=Lax'


def cookies(handler):
    jar = SimpleCookie()
    try:
        jar.load(handler.headers.get('X-Glaud-Web-Cookie') or handler.headers.get('Cookie', ''))
    except Exception:
        return {}
    return {k: v.value for k, v in jar.items()}


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class Browser:
    def __init__(self, app):
        self.app = app
        self.lock = threading.RLock()
        self.storage_lock = threading.RLock()
        self.path = app.data / 'web-auth.json'
        self.uploads = app.data / 'web-uploads'

    def state(self):
        state = gc.read_json(self.path, {})
        now = time.time()
        return {k: {key: v for key, v in state.get(k, {}).items() if v.get('expires', 0) > now}
                for k in ('pending', 'sessions')}

    def save(self, state):
        gc.atomic_write_json(self.path, state)

    def csrf(self, handler):
        if handler.headers.get('Origin') not in ORIGINS or handler.headers.get('X-Glaud-Request') != '1':
            raise WebError(403, 'invalid-origin')

    def user(self, handler):
        if handler.headers.get('X-Glaud-Email-Proof'):
            proof = verify_email_proof(handler.headers['X-Glaud-Email-Proof'], self.app.cfg.get('email_public_key'))
            member = self.app.members.by_email(proof['email']) if proof else None
            if not member:
                return None
            if handler.command not in ('GET', 'HEAD'):
                self.csrf(handler)
            return {'id': member.get('telegram_id') or 0, '_uid': member['uid'],
                    'language_code': self.app.members.preferences(member['uid'])['language'] or 'zh'}
        value = cookies(handler).get(SESSION_COOKIE, '')
        if not SECRET.fullmatch(value):
            return None
        with self.lock:
            entry = self.state()['sessions'].get(digest(value))
        if not entry or not self.app.is_allowed(entry['user']['id']):
            return None
        if handler.command not in ('GET', 'HEAD'):
            self.csrf(handler)
        return entry['user']

    def auth(self, handler, method, action):
        if method != 'POST':
            raise WebError(405, 'method-not-allowed')
        self.csrf(handler)
        handler._read_body()
        with self.lock:
            state = self.state()
            if action == 'start':
                if len(state['pending']) >= 128:
                    raise WebError(429, 'busy')
                # A new attempt replaces this browser's older pending attempt.
                previous = cookies(handler).get(PENDING_COOKIE, '')
                if SECRET.fullmatch(previous):
                    state['pending'].pop(digest(previous), None)
                secret, nonce = secrets.token_hex(32), secrets.token_hex(16)
                code = f'{secrets.randbelow(1000000):06d}'
                state['pending'][digest(secret)] = {'nonce': nonce, 'code': code, 'expires': time.time() + LOGIN_TTL}
                self.save(state)
                handler._send(200, handler._encode_json({'url': f'https://t.me/GetagGlaudBot?start=web_{nonce}',
                                                        'code': code, 'expires_in': LOGIN_TTL}),
                              headers={'Set-Cookie': cookie(PENDING_COOKIE, secret, LOGIN_TTL)})
            elif action == 'finish':
                secret = cookies(handler).get(PENDING_COOKIE, '')
                entry = state['pending'].get(digest(secret)) if SECRET.fullmatch(secret) else None
                if not entry:
                    raise WebError(410, 'login-expired')
                user = entry.get('approved')
                if not user:
                    handler._json(202, {'status': 'pending'})
                    return
                if not self.app.is_allowed(user['id']):
                    raise WebError(403, 'not-allowed')
                # Keep a bounded number of active sessions per account.
                own = sorted((v.get('created', 0), k) for k, v in state['sessions'].items()
                             if v['user']['id'] == user['id'])
                for _, key in own[:-9]:
                    state['sessions'].pop(key, None)
                if len(state['sessions']) >= 4096:
                    raise WebError(429, 'busy')
                value = secrets.token_hex(32)
                state['sessions'][digest(value)] = {'user': user, 'expires': time.time() + SESSION_TTL, 'created': time.time()}
                state['pending'].pop(digest(secret))
                self.save(state)
                handler._send(200, handler._encode_json({'status': 'signed-in'}),
                              headers={'Set-Cookie': cookie(SESSION_COOKIE, value, SESSION_TTL)})
            elif action == 'logout':
                value = cookies(handler).get(SESSION_COOKIE, '')
                state['sessions'].pop(digest(value), None)
                self.save(state)
                handler._send(200, b'{"status":"signed-out"}', headers={'Set-Cookie': cookie(SESSION_COOKIE, '', 0)})
            else:
                raise WebError(404, 'not-found')

    def bot_start(self, nonce, chat_id, uid, lang):
        if not ID.fullmatch(nonce):
            return
        with self.lock:
            state = self.state()
            entry = next((v for v in state['pending'].values() if v['nonce'] == nonce), None)
            if not entry or entry.get('approved'):
                self.app.reply(chat_id, 'This sign-in link has expired. Start again at kuschonink.com/glaud/.')
                return
            code = entry['code']
        zh = lang == 'zh'
        text = (f'登录 kuschonink.com 上的 Glaud？\n\n核对浏览器上的验证码：{code}\n\n'
                '只批准你自己刚刚发起的登录。没有发起登录？请忽略此消息。' if zh else
                f'Sign in to Glaud on kuschonink.com?\n\nCheck the code in your browser: {code}\n\n'
                'Approve only if you started this sign-in. If you did not, ignore this message.')
        self.app.reply(chat_id, text, {'inline_keyboard': [[{'text': '批准登录' if zh else 'Approve sign-in',
                                                            'callback_data': 'glaudweb:' + nonce}]]})

    def approve(self, callback):
        nonce = str(callback.get('data', ''))[len('glaudweb:'):]
        user = callback.get('from') or {}
        message = callback.get('message') or {}
        chat = message.get('chat') or {}
        tg_id = user.get('id')
        if not ID.fullmatch(nonce) or type(tg_id) is not int or user.get('is_bot'):
            return False
        if chat.get('type') != 'private' or chat.get('id') != tg_id or not self.app.is_allowed(tg_id):
            return False
        with self.lock:
            state = self.state()
            entry = next((v for v in state['pending'].values() if v['nonce'] == nonce), None)
            if not entry or entry.get('approved'):
                return False
            entry['approved'] = {'id': tg_id, 'language_code': user.get('language_code', 'en')}
            self.save(state)
        return True

    def _upload(self, uid, upload_id):
        if not ID.fullmatch(upload_id):
            raise WebError(404, 'not-found')
        directory = self.uploads / uid / upload_id
        meta = gc.read_json(directory / 'meta.json', None)
        if not meta or meta['expires'] < time.time():
            raise WebError(410, 'upload-expired')
        return directory, meta

    def _cleanup_uploads(self):
        now = time.time()
        active = []
        for path in self.uploads.glob('*/*/meta.json'):
            try:
                with gc.job_lock(path.parent):
                    meta = gc.read_json(path, {})
                    if meta.get('expires', 0) < now:
                        shutil.rmtree(path.parent)
                    elif not meta.get('completed'):
                        active.append((path.parent.parent.name, meta))
            except FileNotFoundError:
                pass
        return active

    def upload(self, h, method, segs, uid, user):
        if method not in ('GET', 'HEAD'):
            self.csrf(h)
        if len(segs) == 1 and method == 'POST':
            body = h._read_body()
            name, size = body.get('name'), body.get('size')
            if not isinstance(name, str) or len(name) > 255:
                raise WebError(400, 'bad-name')
            name = gc.safe_name(name)
            if name.rsplit('.', 1)[-1].lower() not in gc.INTAKE_EXTS:
                raise WebError(400, 'unsupported-format')
            if type(size) is not int or not 0 < size <= self.app.cfg['max_bytes']:
                raise WebError(413, 'too-large')
            with self.storage_lock:
                active = self._cleanup_uploads()
                if sum(u == uid for u, _ in active) >= 2 or len(active) >= 16:
                    raise WebError(429, 'upload-limit')
                if len([p for p in gc.user_jobs(self.app.data, uid)
                        if (gc.read_meta(p) or {}).get('status') in gc.STATUSES[:4]]) >= 5:
                    raise WebError(429, 'queue-full')
                check_storage(self.app.cfg, uid, size)
                upload_id = secrets.token_hex(16)
                directory = self.uploads / uid / upload_id
                directory.mkdir(mode=0o700, parents=True)
                mime = body.get('mime')
                gc.atomic_write_json(directory / 'meta.json', {'name': name, 'size': size,
                    'mime': mime[:100] if isinstance(mime, str) else '', 'expires': time.time() + UPLOAD_TTL})
                fd = os.open(directory / 'source.part', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                os.close(fd)
            h._json(201, {'upload_id': upload_id, 'offset': 0, 'chunk_size': CHUNK_SIZE})
            return
        if len(segs) not in (2, 3):
            raise WebError(404, 'not-found')
        directory, meta = self._upload(uid, segs[1])
        if len(segs) == 2 and method == 'GET':
            h._json(200, {'offset': (directory / 'source.part').stat().st_size if not meta.get('job_id') else meta['size'],
                          'size': meta['size'], 'job_id': meta.get('job_id')})
        elif len(segs) == 2 and method == 'DELETE':
            with gc.job_lock(directory):
                shutil.rmtree(directory)
            h._json(200, {'status': 'cancelled'})
        elif len(segs) == 2 and method == 'PUT':
            if h.headers.get('Transfer-Encoding'):
                raise WebError(411, 'length-required')
            try:
                length, offset = int(h.headers['Content-Length']), int(h.headers['X-Upload-Offset'])
            except (ValueError, TypeError, KeyError):
                raise WebError(411, 'length-required') from None
            if not 0 < length <= CHUNK_SIZE or offset < 0:
                raise WebError(413, 'too-large')
            with gc.job_lock(directory):
                meta = gc.read_json(directory / 'meta.json')
                if meta.get('job_id'):
                    raise WebError(409, 'already-completed')
                path = directory / 'source.part'
                if path.stat().st_size != offset or offset + length > meta['size']:
                    raise WebError(409, 'offset-mismatch')
                h._body_taken = True
                try:
                    with open(path, 'ab') as stream:
                        left = length
                        while left:
                            chunk = h.rfile.read(min(left, 65536))
                            if not chunk:
                                raise WebError(400, 'upload-interrupted')
                            stream.write(chunk)
                            left -= len(chunk)
                    meta['expires'] = time.time() + UPLOAD_TTL
                    gc.atomic_write_json(directory / 'meta.json', meta)
                except BaseException:
                    with open(path, 'r+b') as stream:
                        stream.truncate(offset)
                    raise
            h._json(200, {'offset': offset + length})
        elif len(segs) == 3 and segs[2] == 'complete' and method == 'POST':
            h._read_body()
            with gc.job_lock(directory):
                meta = gc.read_json(directory / 'meta.json')
                if meta.get('completed'):
                    h._json(200, {'job_id': meta['job_id']})
                    return
                path = directory / 'source.part'
                if not meta.get('job_id') and path.stat().st_size != meta['size']:
                    raise WebError(409, 'upload-incomplete')
                if not meta.get('job_id'):
                    with open(path, 'rb') as stream:
                        sha = hashlib.file_digest(stream, 'sha256').hexdigest()
                    duplicate = self.app.find_duplicate(uid, sha, '')
                    if duplicate:
                        path.unlink()
                        meta.update({'job_id': duplicate['job_id'], 'completed': True})
                        gc.atomic_write_json(directory / 'meta.json', meta)
                        h._json(202, {'job_id': meta['job_id']})
                        return
                    meta.update({'job_id': gc.new_job_id(), 'sha256': sha})
                    # Persist the destination before moving anything: a retry
                    # after a crash can finish this exact job instead of losing it.
                    gc.atomic_write_json(directory / 'meta.json', meta)
                job_id = meta['job_id']
                job = gc.job_dir(self.app.data, uid, job_id)
                if not (job / 'meta.json').exists():
                    (job / 'source').mkdir(mode=0o700, parents=True, exist_ok=True)
                    if path.exists():
                        os.replace(path, job / 'source' / meta['name'])
                    data = gc.new_meta(job_id=job_id, uid=uid, chat_id=user['id'],
                        lang=self.app.user_lang(uid, user.get('language_code')), ask=None, style='verbatim',
                        eta=gc.eta_minutes(meta['size']), source={'name': meta['name'], 'file': 'source/' + meta['name'],
                            'bytes': meta['size'], 'sha256': meta['sha256'], 'kind': 'document', 'mime': meta['mime'], 'received_at': gc.now_iso()})
                    data['notify']['web_only'] = True
                    gc.atomic_write_json(job / 'meta.json', data)
                # Look in queue before .work so the atomic claim rename cannot
                # hide an existing request between the two observations.
                waiting = any((self.app.data / 'queue').glob(f'*-{job_id}.*.json'))
                working = any((self.app.data / 'queue/.work').glob(f'*-{job_id}.*.json'))
                if not waiting and not working and gc.read_meta(job).get('status') == 'queued':
                    gc.enqueue(self.app.data, uid, job_id, 'transcribe')
                meta['completed'] = True
                gc.atomic_write_json(directory / 'meta.json', meta)
            h._json(202, {'job_id': job_id})
        else:
            raise WebError(405, 'method-not-allowed')


if __name__ == '__main__':
    import sys
    from types import SimpleNamespace
    if sys.argv[1:] != ['--cleanup-uploads']:
        raise SystemExit('usage: glaud_web.py --cleanup-uploads')
    browser = Browser(SimpleNamespace(data=gc.load_config()['data']))
    browser._cleanup_uploads()
    print('retention: swept expired browser upload parts')
