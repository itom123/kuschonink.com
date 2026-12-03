"""Tests for app/app.py (bot + HTTP API). Stdlib only: python3 -m unittest discover -s tests -p 'test_app*.py'."""
from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import types
import unittest
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'app'))
if sys.platform == 'win32':  # glaud_common uses fcntl; only for running the suite on a dev PC
    fc = types.ModuleType('fcntl')
    fc.LOCK_EX, fc.LOCK_UN, fc.LOCK_NB, fc.flock = 2, 8, 4, lambda fd, op: None
    sys.modules.setdefault('fcntl', fc)

import glaud_common as gc  # noqa: E402
import app as glaud_app  # noqa: E402
from botapi import BotApi  # noqa: E402

TOKEN = '123456:FAKE-TOKEN-for-tests'
USER_A, USER_B = 1001, 2002


def make_init_data(token=TOKEN, user_id=USER_A, auth_date=None, lang='en', tamper=False, drop_hash=False):
    user = json.dumps({'id': user_id, 'first_name': 'T', 'language_code': lang}, separators=(',', ':'))
    fields = {'auth_date': str(int(time.time()) if auth_date is None else auth_date), 'query_id': 'AAH-test', 'user': user}
    dcs = '\n'.join(f'{k}={fields[k]}' for k in sorted(fields))
    secret = hmac.new(b'WebAppData', token.encode(), hashlib.sha256).digest()
    h = hmac.new(secret, dcs.encode(), hashlib.sha256).hexdigest()
    if tamper:
        fields['user'] = fields['user'].replace(str(user_id), str(user_id + 1))
    if not drop_hash:
        fields['hash'] = h
    return urlencode(fields)


class FakeExport(types.ModuleType):
    def build_markdown(self, jdir):
        return '# md ' + Path(jdir).name

    def build_text(self, jdir):
        return 'txt ' + Path(jdir).name

    def build_docx(self, jdir):
        return b'PK\x03\x04fake-docx'


class TmpMixin:
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='glaudtest'))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.data = self.tmp / 'data'
        self.tgapi = self.tmp / 'tgapi'
        (self.tgapi / 'tok' / 'documents').mkdir(parents=True)
        gc.ensure_dirs(self.data)
        self._saved_export = sys.modules.get('glaud_export')
        sys.modules['glaud_export'] = FakeExport('glaud_export')
        self.addCleanup(self._restore_export)

    def _restore_export(self):
        if self._saved_export is None:
            sys.modules.pop('glaud_export', None)
        else:
            sys.modules['glaud_export'] = self._saved_export

    def allow(self, *ids):
        gc.atomic_write_json(self.data / 'allowlist.json', {'users': list(ids), 'updated_at': gc.now_iso()})

    def cfg(self, botapi_root='http://127.0.0.1:9', public='https://example.test/glaud/', notes=True):
        env = {'HOME': str(self.tmp), 'GLAUD_DATA': str(self.data), 'GLAUD_BOTAPI_ROOT': botapi_root,
               'GLAUD_TGAPI_DIR': str(self.tgapi), 'GLAUD_BOT_TOKEN': TOKEN, 'GLAUD_PUBLIC_URL': public}
        if notes:                                   # the default (no GLAUD_NOTES, no key) is transcript only
            env.update({'GLAUD_NOTES': 'on', 'GLAUD_LLM_API_KEY': 'test-llm-key'})
        return gc.load_config(env)

    def make_job(self, tg_id=USER_A, status='done', notes=True, speakers=('SPEAKER_01', 'SPEAKER_02'), name='meeting.m4a', job_id=None, **over):
        uid = gc.uid_for(tg_id)
        job_id = job_id or gc.new_job_id()
        jdir = gc.job_dir(self.data, uid, job_id)
        (jdir / 'source').mkdir(parents=True)
        (jdir / 'result').mkdir()
        (jdir / 'notes').mkdir()
        meta = gc.new_meta(job_id=job_id, uid=uid, chat_id=tg_id, lang='zh', ask=None, style='auto',
                           source={'name': name, 'file': f'source/{name}', 'bytes': 10, 'sha256': 'ab' * 32, 'kind': 'audio',
                                   'mime': 'audio/mp4', 'received_at': gc.now_iso()})
        meta['status'] = status
        if status == 'done':
            (jdir / 'result' / 'transcript.txt').write_bytes(b'SPEAKER_01: hello\nSPEAKER_02: hi\n')
            utts = [{'start': 0.0, 'end': 1.0, 'speaker': s, 'text': f'text {i}'} for i, s in enumerate(speakers)]
            (jdir / 'result' / 'utterances.json').write_text(json.dumps(utts), encoding='utf-8')
            meta['speakers'] = len(speakers)
        if notes and status == 'done':
            (jdir / 'notes' / 'minutes-1.md').write_text('# Minutes\n\nlong body ' + 'x' * 100, encoding='utf-8')
            meta['notes'] = [{'file': 'notes/minutes-1.md', 'style': 'minutes', 'ask': None, 'created_at': gc.now_iso(),
                              'model': 'm', 'summary': 'Short summary text'}]
        meta.update(over)
        gc.atomic_write_json(jdir / 'meta.json', meta)
        return job_id, jdir


# ------------------------------------------------------------------ pure functions

class TestInitData(unittest.TestCase):
    def test_valid(self):
        u = glaud_app.verify_init_data(make_init_data(), TOKEN)
        self.assertEqual(u['id'], USER_A)

    def test_tampered(self):
        self.assertIsNone(glaud_app.verify_init_data(make_init_data(tamper=True), TOKEN))

    def test_wrong_token(self):
        self.assertIsNone(glaud_app.verify_init_data(make_init_data(token='1:other'), TOKEN))

    def test_expired_and_boundary(self):
        old = int(time.time()) - 24 * 3600 - 60
        self.assertIsNone(glaud_app.verify_init_data(make_init_data(auth_date=old), TOKEN))
        ok = int(time.time()) - 23 * 3600
        self.assertIsNotNone(glaud_app.verify_init_data(make_init_data(auth_date=ok), TOKEN))

    def test_future(self):
        self.assertIsNone(glaud_app.verify_init_data(make_init_data(auth_date=int(time.time()) + 3600), TOKEN))

    def test_missing_hash_and_empty(self):
        self.assertIsNone(glaud_app.verify_init_data(make_init_data(drop_hash=True), TOKEN))
        self.assertIsNone(glaud_app.verify_init_data('', TOKEN))
        self.assertIsNone(glaud_app.verify_init_data('garbage', TOKEN))
        self.assertIsNone(glaud_app.verify_init_data(make_init_data(), ''))

    def test_duplicate_fields_rejected(self):
        self.assertIsNone(glaud_app.verify_init_data(make_init_data() + '&auth_date=1', TOKEN))


class TestDlToken(unittest.TestCase):
    uid = gc.uid_for(USER_A)
    jid = '20261117T171500Z-ab12cd'

    def test_roundtrip(self):
        t = glaud_app.make_dl_token(TOKEN, self.uid, self.jid, 'md', int(time.time()) + 60)
        st, obj = glaud_app.verify_dl_token(TOKEN, t)
        self.assertEqual((st, obj['u'], obj['j'], obj['f']), ('ok', self.uid, self.jid, 'md'))

    def test_expired(self):
        t = glaud_app.make_dl_token(TOKEN, self.uid, self.jid, 'md', int(time.time()) - 1)
        self.assertEqual(glaud_app.verify_dl_token(TOKEN, t)[0], 'expired')

    def test_tampered_and_wrong_key(self):
        t = glaud_app.make_dl_token(TOKEN, self.uid, self.jid, 'md', int(time.time()) + 60)
        p, s = t.split('.')
        evil = glaud_app.make_dl_token(TOKEN, gc.uid_for(USER_B), self.jid, 'md', int(time.time()) + 60).split('.')[0]
        self.assertEqual(glaud_app.verify_dl_token(TOKEN, evil + '.' + s)[0], 'invalid')
        self.assertEqual(glaud_app.verify_dl_token(TOKEN, p + '.' + s[:-2] + 'AA')[0], 'invalid')
        self.assertEqual(glaud_app.verify_dl_token('1:other', t)[0], 'invalid')
        for bad in ('', 'abc', '.', 'a.b', None, 'x' * 2000):
            self.assertEqual(glaud_app.verify_dl_token(TOKEN, bad)[0], 'invalid')

    def test_bad_format_value(self):
        t = glaud_app.make_dl_token(TOKEN, self.uid, self.jid, 'exe', int(time.time()) + 60)
        self.assertEqual(glaud_app.verify_dl_token(TOKEN, t)[0], 'invalid')


class TestPathMapping(TmpMixin, unittest.TestCase):
    def test_ok(self):
        f = self.tgapi / 'tok' / 'documents' / 'file_1.m4a'
        f.write_bytes(b'x')
        got = glaud_app.map_tgapi_path('/var/lib/telegram-bot-api/tok/documents/file_1.m4a', self.tgapi)
        self.assertEqual(got, Path(os.path.realpath(f)))
        self.assertEqual(glaud_app.map_tgapi_path('tok/documents/file_1.m4a', self.tgapi), got)

    def test_refused(self):
        for p in ('/etc/passwd', '/var/lib/telegram-bot-api-evil/x', '/var/lib/telegram-bot-api', '/var/lib/telegram-bot-api/',
                  '/var/lib/telegram-bot-api/../../etc/passwd', '/var/lib/telegram-bot-api/tok/../../x',
                  '../x', 'tok/../../x', '', None, 123, '/var/lib/telegram-bot-api/a\x00b'):
            self.assertIsNone(glaud_app.map_tgapi_path(p, self.tgapi), p)

    def test_double_slash_does_not_escape(self):
        got = glaud_app.map_tgapi_path('/var/lib/telegram-bot-api//etc/passwd', self.tgapi)
        self.assertTrue(got is None or str(got).startswith(os.path.realpath(self.tgapi)))

    def test_symlink_outside(self):
        outside = self.tmp / 'outside.txt'
        outside.write_text('secret')
        link = self.tgapi / 'tok' / 'documents' / 'evil'
        try:
            os.symlink(outside, link)
        except (OSError, NotImplementedError):
            self.skipTest('symlinks unavailable')
        self.assertIsNone(glaud_app.map_tgapi_path('/var/lib/telegram-bot-api/tok/documents/evil', self.tgapi))

    def test_symlink_inside_ok(self):
        real = self.tgapi / 'tok' / 'documents' / 'real.mp3'
        real.write_bytes(b'x')
        link = self.tgapi / 'tok' / 'documents' / 'alias.mp3'
        try:
            os.symlink(real, link)
        except (OSError, NotImplementedError):
            self.skipTest('symlinks unavailable')
        self.assertIsNotNone(glaud_app.map_tgapi_path('/var/lib/telegram-bot-api/tok/documents/alias.mp3', self.tgapi))


class TestCaptionStyle(unittest.TestCase):
    def test_map(self):
        s = glaud_app.style_from_caption
        self.assertEqual(s('整理成会议纪要'), 'minutes')
        self.assertEqual(s('Please write minutes'), 'minutes')
        self.assertEqual(s('韩语课'), 'class')
        self.assertEqual(s('Lecture notes please'), 'class')
        self.assertEqual(s('采访稿'), 'interview')
        self.assertEqual(s('customer interview'), 'interview')
        self.assertEqual(s('逐字稿'), 'verbatim')
        self.assertEqual(s('summarize'), 'summary')
        self.assertEqual(s('what did the client object to?'), 'auto')
        self.assertEqual(s('classify these'), 'auto')
        self.assertEqual(s(''), 'auto')
        self.assertEqual(s(None), 'auto')


# ------------------------------------------------------------------ HTTP API

class ApiClient:
    def __init__(self, port):
        self.port = port

    def req(self, method, path, body=None, init=None, headers=None, raw=None):
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        h = dict(headers or {})
        if init is not None:
            h['X-Telegram-Init-Data'] = init
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            h['Content-Type'] = 'application/json'
        c.request(method, path, body=data, headers=h)
        r = c.getresponse()
        payload = r.read()
        hdrs = {k.lower(): v for k, v in r.getheaders()}
        c.close()
        return r.status, hdrs, payload

    def j(self, method, path, body=None, init=None, **kw):
        st, h, p = self.req(method, path, body, init, **kw)
        return st, (json.loads(p) if p and h.get('content-type', '').startswith('application/json') else p)


class TestHttpApi(TmpMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.allow(USER_A)
        (self.tmp / 'static').mkdir()
        (self.tmp / 'static' / 'index.html').write_text('<html>glaud</html>')
        (self.tmp / 'static' / 'app.js').write_text('//js')
        (self.tmp / 'static' / 'secret.txt').write_text('nope')
        self.app = glaud_app.App(self.cfg(), static_dir=self.tmp / 'static')
        self.srv = self.app.make_server('127.0.0.1', 0)
        threading.Thread(target=self.srv.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.c = ApiClient(self.srv.server_address[1])
        self.init = make_init_data()

    def test_static_and_redirect(self):
        st, h, p = self.c.req('GET', '/glaud/')
        self.assertEqual((st, p), (200, b'<html>glaud</html>'))
        self.assertEqual(h['cache-control'], 'no-store')
        self.assertEqual(self.c.req('GET', '/glaud/static/app.js')[0], 200)
        self.assertEqual(self.c.req('GET', '/glaud/static/secret.txt')[0], 404)
        self.assertEqual(self.c.req('GET', '/glaud/static/../../etc/passwd')[0], 404)
        self.assertEqual(self.c.req('GET', '/glaud/static/%2e%2e/x')[0], 404)
        self.assertEqual(self.c.req('GET', '/glaud/static/')[0], 404)
        st, h, _ = self.c.req('GET', '/glaud')
        self.assertEqual((st, h['location']), (301, '/glaud/'))
        self.assertEqual(self.c.req('GET', '/other')[0], 404)

    def test_auth(self):
        self.assertEqual(self.c.j('GET', '/glaud/api/me')[0], 401)
        self.assertEqual(self.c.j('GET', '/glaud/api/me', init='bogus')[0], 401)
        self.assertEqual(self.c.j('GET', '/glaud/api/me', init=make_init_data(tamper=True))[0], 401)
        self.assertEqual(self.c.j('GET', '/glaud/api/me', init=make_init_data(auth_date=1))[0], 401)
        st, body = self.c.j('GET', '/glaud/api/me', init=make_init_data(user_id=USER_B))
        self.assertEqual((st, body), (403, {'error': 'not-allowed'}))
        st, body = self.c.j('GET', '/glaud/api/me', init=self.init)
        self.assertEqual((st, body), (200, {'lang': 'en', 'allowed': True, 'notes': True, 'max_bytes': 2147483648,
            'admin': False, 'email': None, 'preferences': {'language': None, 'export_format': 'txt', 'speaker_names': []},
            'retention': {'audio_days': 7, 'transcript_days': 30}}))
        st, h, _ = self.c.req('GET', '/glaud/api/me', init=self.init)
        self.assertEqual(h['cache-control'], 'no-store')

    def test_manual_allowlist(self):
        gc.atomic_write_json(self.data / 'manual-allowlist.json', {'users': [USER_B]})
        self.assertEqual(self.c.j('GET', '/glaud/api/me', init=make_init_data(user_id=USER_B))[0], 200)

    def test_list_and_detail(self):
        jid, jdir = self.make_job()
        gc.atomic_write_json(jdir / 'speakers.json', {'SPEAKER_01': 'Zhang'})
        st, body = self.c.j('GET', '/glaud/api/jobs', init=self.init)
        self.assertEqual(st, 200)
        self.assertEqual(len(body['jobs']), 1)
        row = body['jobs'][0]
        self.assertEqual((row['job_id'], row['name'], row['status'], row['notes_count']), (jid, 'meeting.m4a', 'done', 1))
        self.assertEqual(row['speakers'], 2, 'a count')
        st, d = self.c.j('GET', f'/glaud/api/jobs/{jid}', init=self.init)
        self.assertEqual(st, 200)
        self.assertNotIn('chat_id', d)
        self.assertNotIn('user', d)
        self.assertEqual(d['speaker_names'], {'SPEAKER_01': 'Zhang'})
        self.assertEqual((d['name'], d['warnings'], d['analyzing_notes']), ('meeting.m4a', [], False))
        self.assertEqual([(u['speaker'], u['display']) for u in d['utterances']], [('SPEAKER_01', 'Zhang'), ('SPEAKER_02', 'SPEAKER_02')])
        self.assertIn('# Minutes', d['notes'][0]['markdown'])
        self.assertEqual(d['notes'][0]['summary'], 'Short summary text')

    def test_note_path_traversal_ignored(self):
        jid, jdir = self.make_job()
        (self.tmp / 'evil.md').write_text('EVIL')
        meta = gc.read_meta(jdir)
        meta['notes'][0]['file'] = '../../../../../evil.md'
        gc.atomic_write_json(jdir / 'meta.json', meta)
        st, d = self.c.j('GET', f'/glaud/api/jobs/{jid}', init=self.init)
        self.assertEqual(d['notes'][0]['markdown'], '')

    def test_cross_user_and_bad_ids(self):
        self.allow(USER_A, USER_B)
        jid, _ = self.make_job(tg_id=USER_B)
        initb = make_init_data(user_id=USER_B)
        self.assertEqual(self.c.j('GET', f'/glaud/api/jobs/{jid}', init=initb)[0], 200)
        for method, suffix, body in (('GET', '', None), ('DELETE', '', None), ('POST', '/notes', {'style': 'summary'}),
                                      ('POST', '/speakers', {'names': {'SPEAKER_01': 'x'}}), ('GET', '/export?format=md', None),
                                      ('POST', '/export-link', {'format': 'md'})):
            st, _ = self.c.j(method, f'/glaud/api/jobs/{jid}{suffix}', body, init=self.init)
            self.assertEqual(st, 404, (method, suffix))
        self.assertEqual(self.c.j('GET', '/glaud/api/jobs', init=self.init)[1], {'jobs': []})
        for bad in ('../x', '20261117T171500Z-ZZZZZZ', 'abc', '..%2f..'):
            self.assertEqual(self.c.j('GET', f'/glaud/api/jobs/{bad}', init=self.init)[0], 404)
        self.assertTrue((self.data / 'users' / gc.uid_for(USER_B) / 'jobs' / jid).is_dir())

    def test_notes_post(self):
        jid, _ = self.make_job()
        p = f'/glaud/api/jobs/{jid}/notes'
        self.assertEqual(self.c.j('POST', p, {'style': 'nope'}, init=self.init)[0], 400)
        self.assertEqual(self.c.j('POST', p, {'style': 'summary', 'ask': 5}, init=self.init)[0], 400)
        st, _ = self.c.j('POST', p, {'style': 'minutes', 'ask': ' focus on risks '}, init=self.init)
        self.assertEqual(st, 202)
        q = sorted((self.data / 'queue').glob('*.json'))
        self.assertEqual(len(q), 1)
        req = json.loads(q[0].read_text())
        self.assertEqual((req['op'], req['job_id'], req['params']), ('analyze', jid, {'style': 'minutes', 'ask': 'focus on risks'}))
        self.assertEqual(self.c.j('POST', p, {'style': 'minutes'}, init=self.init)[0], 409)  # already queued

    def test_notes_error_surfaced_and_cleared_on_new_request(self):
        jid, jdir = self.make_job(notes_error='analysis-unavailable')
        d = self.c.j('GET', f'/glaud/api/jobs/{jid}', init=self.init)[1]
        self.assertEqual((d['notes_error'], d['analyzing_notes']), ('analysis-unavailable', False))
        self.assertEqual(self.c.j('POST', f'/glaud/api/jobs/{jid}/notes', {'style': 'summary'}, init=self.init)[0], 202)
        self.assertIsNone(gc.read_meta(jdir)['notes_error'], 'cleared when the new request is queued')
        d = self.c.j('GET', f'/glaud/api/jobs/{jid}', init=self.init)[1]
        self.assertEqual((d['notes_error'], d['analyzing_notes']), (None, True), 'queued counts as analysing')
        # while the engine works on it, an old code is never shown
        for p in (self.data / 'queue').glob('*.json'):
            p.unlink()
        gc.update_meta(jdir, lambda m: m.update(analyzing_notes=True, notes_error='internal'))
        self.assertIsNone(self.c.j('GET', f'/glaud/api/jobs/{jid}', init=self.init)[1]['notes_error'])
        jid2, _ = self.make_job()
        self.assertIsNone(self.c.j('GET', f'/glaud/api/jobs/{jid2}', init=self.init)[1]['notes_error'])

    def test_transcript_only_api(self):
        st, body = self.c.j('GET', '/glaud/api/me', init=self.init)
        self.assertEqual((st, body['notes']), (200, True))
        self.app.notes = False
        st, body = self.c.j('GET', '/glaud/api/me', init=self.init)
        self.assertEqual((st, body['notes'], body['allowed']), (200, False, True))
        jid, jdir = self.make_job(notes=False)
        st, body = self.c.j('POST', f'/glaud/api/jobs/{jid}/notes', {'style': 'summary'}, init=self.init)
        self.assertEqual((st, body), (409, {'error': 'notes-disabled'}))
        self.assertEqual(list((self.data / 'queue').glob('*.json')), [])
        d = self.c.j('GET', f'/glaud/api/jobs/{jid}', init=self.init)[1]
        self.assertEqual((d['notes'], len(d['utterances'])), ([], 2))
        self.assertEqual(self.c.j('POST', f'/glaud/api/jobs/{jid}/speakers', {'names': {'SPEAKER_01': 'A'}}, init=self.init)[0], 200)
        self.assertEqual(self.c.j('POST', f'/glaud/api/jobs/{jid}/export-link', {'format': 'txt'}, init=self.init)[0], 200)

    def test_notes_post_state_checks(self):
        jid, _ = self.make_job(status='transcribing')
        self.assertEqual(self.c.j('POST', f'/glaud/api/jobs/{jid}/notes', {'style': 'summary'}, init=self.init)[0], 409)
        jid2, _ = self.make_job(analyzing_notes=True)
        self.assertEqual(self.c.j('POST', f'/glaud/api/jobs/{jid2}/notes', {'style': 'summary'}, init=self.init)[0], 409)
        self.assertEqual(list((self.data / 'queue').glob('*.json')), [])

    def test_speakers(self):
        jid, jdir = self.make_job()
        p = f'/glaud/api/jobs/{jid}/speakers'
        st, body = self.c.j('POST', p, {'names': {'SPEAKER_01': ' Zhang '}}, init=self.init)
        self.assertEqual((st, body), (200, {'speaker_names': {'SPEAKER_01': 'Zhang'}}))
        self.assertEqual(self.c.j('POST', p, {'names': {'SPEAKER_99': 'x'}}, init=self.init)[0], 400)
        self.assertEqual(self.c.j('POST', p, {'names': {'SPEAKER_02': 'x' * 41}}, init=self.init)[0], 400)
        self.assertEqual(self.c.j('POST', p, {'names': {'SPEAKER_02': 'a\x00b'}}, init=self.init)[0], 400)
        self.assertEqual(self.c.j('POST', p, {'names': {'SPEAKER_02': 'a\nb'}}, init=self.init)[0], 400)
        self.assertEqual(self.c.j('POST', p, {'names': {'SPEAKER_02': 5}}, init=self.init)[0], 400)
        self.assertEqual(self.c.j('POST', p, {'names': 'x'}, init=self.init)[0], 400)
        self.assertEqual(self.c.j('POST', p, {}, init=self.init)[0], 400)
        st, body = self.c.j('POST', p, {'names': {'SPEAKER_02': '李老师', 'SPEAKER_01': ''}}, init=self.init)
        self.assertEqual(body['speaker_names'], {'SPEAKER_02': '李老师'})
        st, body = self.c.j('POST', p, {'names': {'SPEAKER_02': None}}, init=self.init)
        self.assertEqual(body['speaker_names'], {})
        self.c.j('POST', p, {'names': {'SPEAKER_02': '李老师'}}, init=self.init)
        self.assertEqual(json.loads((jdir / 'speakers.json').read_text(encoding='utf-8')), {'SPEAKER_02': '李老师'})

    def test_body_limits(self):
        jid, _ = self.make_job()
        p = f'/glaud/api/jobs/{jid}/notes'
        big = json.dumps({'style': 'summary', 'ask': 'x' * 70000}).encode()
        self.assertEqual(self.c.j('POST', p, init=self.init, raw=big)[0], 413)
        self.assertEqual(self.c.j('POST', p, init=self.init, raw=b'{not json')[0], 400)
        self.assertEqual(self.c.j('POST', p, init=self.init, raw=b'[1,2]')[0], 400)
        self.assertEqual(self.c.j('POST', p, init=self.init)[0], 400)  # empty body

    def test_method_errors(self):
        jid, _ = self.make_job()
        self.assertEqual(self.c.j('GET', f'/glaud/api/jobs/{jid}/notes', init=self.init)[0], 405)
        self.assertEqual(self.c.j('POST', '/glaud/api/me', {}, init=self.init)[0], 405)
        self.assertEqual(self.c.j('PUT', f'/glaud/api/jobs/{jid}', {}, init=self.init)[0], 405)
        self.assertEqual(self.c.j('GET', '/glaud/api/nothing', init=self.init)[0], 404)

    def test_error_before_body_is_read_still_reaches_the_client(self):
        # 405/401/404 are decided before the body is read. The server must consume the body anyway:
        # closing with unread bytes sends RST and the client can lose the response (seen 1 run in 4).
        body = {'pad': 'x' * 60000}
        for _ in range(150):
            self.assertEqual(self.c.j('POST', '/glaud/api/me', body, init=self.init)[0], 405)
            self.assertEqual(self.c.j('POST', '/glaud/api/jobs/x/notes', body)[0], 401)
            self.assertEqual(self.c.j('POST', '/glaud/nothing', body, init=self.init)[0], 404)

    def test_export_and_link(self):
        jid, _ = self.make_job()
        for fmt, ctype_part, prefix in (('md', 'markdown', b'# md'), ('txt', 'text/plain', b'txt'), ('docx', 'wordprocessingml', b'PK')):
            st, h, p = self.c.req('GET', f'/glaud/api/jobs/{jid}/export?format={fmt}', init=self.init)
            self.assertEqual(st, 200, fmt)
            self.assertIn(ctype_part, h['content-type'])
            self.assertIn('attachment', h['content-disposition'])
            self.assertIn(f'meeting.{fmt}', h['content-disposition'])
            self.assertTrue(p.startswith(prefix))
        self.assertEqual(self.c.j('GET', f'/glaud/api/jobs/{jid}/export?format=pdf', init=self.init)[0], 400)
        self.assertEqual(self.c.j('GET', f'/glaud/api/jobs/{jid}/export', init=self.init)[0], 400)
        st, body = self.c.j('POST', f'/glaud/api/jobs/{jid}/export-link', {'format': 'md'}, init=self.init)
        self.assertEqual(st, 200)
        self.assertTrue(body['url'].startswith('https://example.test/glaud/dl/'))
        self.assertEqual(body['file_name'], 'meeting.md')
        tok = body['url'].rsplit('/dl/', 1)[1]
        st, h, p = self.c.req('GET', f'/glaud/dl/{tok}')  # no initData
        self.assertEqual((st, p), (200, b'# md ' + jid.encode()))
        self.assertIn('attachment', h['content-disposition'])
        self.assertEqual(self.c.j('POST', f'/glaud/api/jobs/{jid}/export-link', {'format': 'x'}, init=self.init)[0], 400)

    def test_export_link_relative_without_public_url(self):
        self.app.public_url = ''
        jid, _ = self.make_job()
        st, body = self.c.j('POST', f'/glaud/api/jobs/{jid}/export-link', {'format': 'txt'}, init=self.init)
        self.assertTrue(body['url'].startswith('dl/'))

    def test_dl_failures(self):
        jid, jdir = self.make_job()
        uid = gc.uid_for(USER_A)
        exp = glaud_app.make_dl_token(TOKEN, uid, jid, 'md', int(time.time()) - 5)
        self.assertEqual(self.c.j('GET', f'/glaud/dl/{exp}')[0], 410)
        good = glaud_app.make_dl_token(TOKEN, uid, jid, 'md', int(time.time()) + 60)
        self.assertEqual(self.c.j('GET', f'/glaud/dl/{good[:-3]}AAA')[0], 403)
        self.assertEqual(self.c.j('GET', '/glaud/dl/garbage')[0], 403)
        forged = glaud_app.make_dl_token('9:other', uid, jid, 'md', int(time.time()) + 60)
        self.assertEqual(self.c.j('GET', f'/glaud/dl/{forged}')[0], 403)
        # job deleted after the link was made
        shutil.rmtree(jdir)
        self.assertEqual(self.c.j('GET', f'/glaud/dl/{good}')[0], 404)

    def test_export_not_ready_and_failure(self):
        jid, _ = self.make_job(status='transcribing')
        self.assertEqual(self.c.j('GET', f'/glaud/api/jobs/{jid}/export?format=md', init=self.init)[0], 409)
        jid2, _ = self.make_job()
        sys.modules['glaud_export'].build_markdown = lambda j: (_ for _ in ()).throw(RuntimeError('boom'))
        st, body = self.c.j('GET', f'/glaud/api/jobs/{jid2}/export?format=md', init=self.init)
        self.assertEqual((st, body), (500, {'error': 'export-failed'}))

    def test_delete(self):
        jid, jdir = self.make_job()
        gc.enqueue(self.data, gc.uid_for(USER_A), jid, 'analyze', style='summary', ask=None)
        self.assertEqual(self.c.j('DELETE', f'/glaud/api/jobs/{jid}', init=self.init)[0], 409)
        self.assertTrue(jdir.is_dir())
        claimed = gc.claim_next(self.data)  # in progress in .work is still busy
        self.assertEqual(self.c.j('DELETE', f'/glaud/api/jobs/{jid}', init=self.init)[0], 409)
        gc.finish_claim(claimed[0])
        gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        if sys.platform == 'win32':
            self.skipTest('renaming a directory holding an open lock fd is POSIX-only (busy checks above passed)')
        st, body = self.c.j('DELETE', f'/glaud/api/jobs/{jid}', init=self.init)
        self.assertEqual((st, body), (200, {'ok': True}))
        self.assertFalse(jdir.exists())
        self.assertEqual(list((self.data / 'outbox').glob('*.json')), [])
        self.assertEqual(self.c.j('GET', f'/glaud/api/jobs/{jid}', init=self.init)[0], 404)
        self.assertEqual([p.name for p in jdir.parent.iterdir()], [])


# ------------------------------------------------------------------ mock Bot API

class MockBotApi:
    def __init__(self):
        self.calls: list[tuple[str, dict]] = []
        self.docs: list[dict] = []
        self.updates: list[dict] = []
        self.ignore_offset = False
        self.fail: dict[str, list] = {}
        self.file_paths: dict[str, str] = {}
        self.lock = threading.Lock()
        mock = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                n = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(n)
                prefix = f'/bot{TOKEN}/'
                if not self.path.startswith(prefix):
                    return self._out(404, {'ok': False, 'error_code': 404, 'description': 'Not Found'})
                method = self.path[len(prefix):]
                ctype = self.headers.get('Content-Type', '')
                with mock.lock:
                    if mock.fail.get(method):
                        code = mock.fail[method].pop(0)
                        params = {'retry_after': 1} if code == 429 else {}
                        return self._out(code, {'ok': False, 'error_code': code, 'description': 'forced', 'parameters': params})
                    if ctype.startswith('multipart/'):
                        msg = BytesParser(policy=HTTP).parsebytes(b'Content-Type: ' + ctype.encode() + b'\r\n\r\n' + body)
                        parts = {}
                        for part in msg.iter_parts():
                            nm = part.get_param('name', header='content-disposition')
                            parts[nm] = {'filename': part.get_filename(), 'data': part.get_payload(decode=True)}
                        mock.docs.append(parts)
                        params = {k: (v['data'].decode() if not v['filename'] else v['filename']) for k, v in parts.items()}
                        mock.calls.append((method, params))
                        return self._out(200, {'ok': True, 'result': {'message_id': 1}})
                    params = json.loads(body.decode() or '{}')
                    mock.calls.append((method, params))
                    result = mock.handle(method, params)
                self._out(200, {'ok': True, 'result': result})

            def _out(self, status, obj):
                raw = json.dumps(obj).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.srv.daemon_threads = True
        threading.Thread(target=self.srv.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        self.url = f'http://127.0.0.1:{self.srv.server_address[1]}'

    def handle(self, method, params):
        if method == 'getUpdates':
            off = params.get('offset')
            if off is not None and not self.ignore_offset:
                self.updates = [u for u in self.updates if u['update_id'] >= off]
            return list(self.updates[:100])
        if method == 'getFile':
            return {'file_id': params['file_id'], 'file_path': self.file_paths.get(params['file_id'], '/var/lib/telegram-bot-api/tok/documents/file_0.m4a')}
        if method == 'sendMessage':
            return {'message_id': 1}
        return True

    def stop(self):
        self.srv.shutdown()
        self.srv.server_close()

    def of(self, method):
        return [p for m, p in self.calls if m == method]


def msg_update(upd_id, tg_id=USER_A, text=None, chat_type='private', lang='zh', **fields):
    m = {'message_id': upd_id, 'date': 0, 'chat': {'id': tg_id, 'type': chat_type}, 'from': {'id': tg_id, 'is_bot': False, 'language_code': lang}}
    if text is not None:
        m['text'] = text
    m.update(fields)
    return {'update_id': upd_id, 'message': m}


def audio_update(upd_id, caption=None, file_id='F1', name='meeting.m4a', tg_id=USER_A, **kw):
    f = {'audio': {'file_id': file_id, 'file_unique_id': 'u', 'duration': 600, 'file_name': name, 'mime_type': 'audio/mp4', 'file_size': 1600}}
    if caption:
        f['caption'] = caption
    return msg_update(upd_id, tg_id=tg_id, **f, **kw)


class BotBase(TmpMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.mock = MockBotApi()
        self.addCleanup(self.mock.stop)
        (self.tgapi / 'tok' / 'documents' / 'file_0.m4a').write_bytes(b'synthetic-audio-' * 100)
        self.allow(USER_A)
        self.app = glaud_app.App(self.cfg(self.mock.url), poll_timeout=0)
        self.app.redeliver_sleep = 0.0

    def texts(self):
        return [p['text'] for p in self.mock.of('sendMessage')]

    def state(self):
        return json.loads((self.data / 'bot-state.json').read_text())


class TestBotFlow(BotBase):
    def test_media_creates_job(self):
        self.mock.updates = [audio_update(100, caption='整理成会议纪要')]
        self.assertEqual(self.app.poll_once(), 1)
        uid = gc.uid_for(USER_A)
        jobs = gc.user_jobs(self.data, uid)
        self.assertEqual(len(jobs), 1)
        meta = gc.read_meta(jobs[0])
        self.assertEqual((meta['status'], meta['style'], meta['ask'], meta['lang'], meta['chat_id']), ('queued', 'minutes', '整理成会议纪要', 'zh', USER_A))
        self.assertEqual(meta['source']['name'], 'meeting.m4a')
        self.assertEqual(meta['source']['bytes'], 1600)
        self.assertEqual(meta['source']['sha256'], hashlib.sha256(b'synthetic-audio-' * 100).hexdigest())
        self.assertEqual((jobs[0] / 'source' / 'meeting.m4a').read_bytes(), b'synthetic-audio-' * 100)
        self.assertFalse((self.tgapi / 'tok' / 'documents' / 'file_0.m4a').exists(), 'moved, not copied')
        self.assertTrue(meta['notify']['received_sent'])
        self.assertEqual(oct(os.stat(jobs[0] / 'source' / 'meeting.m4a').st_mode & 0o777) if sys.platform != 'win32' else '0o600', '0o600')
        q = [json.loads(p.read_text()) for p in (self.data / 'queue').glob('*.json')]
        self.assertEqual([(x['op'], x['job_id'], x['user']) for x in q], [('transcribe', meta['job_id'], uid)])
        t = self.texts()
        self.assertEqual(len(t), 1)
        self.assertIn('meeting.m4a', t[0])
        self.assertIn('分钟', t[0])
        self.assertEqual(self.state()['offset'], 101)

    def test_english_user_and_eta(self):
        self.mock.updates = [audio_update(5, lang='en')]
        self.app.poll_once()
        self.assertIn('Received', self.texts()[0])
        meta = gc.read_meta(gc.user_jobs(self.data, gc.uid_for(USER_A))[0])
        self.assertEqual(meta['lang'], 'en')
        self.assertEqual(meta['eta_minutes'], gc.eta_minutes(1600, 600))

    def test_voice_and_document_rules(self):
        (self.tgapi / 'tok' / 'documents' / 'file_0.m4a').write_bytes(b'v1')
        self.mock.updates = [msg_update(1, voice={'file_id': 'V', 'duration': 3, 'mime_type': 'audio/ogg', 'file_size': 2})]
        self.app.poll_once()
        j = gc.user_jobs(self.data, gc.uid_for(USER_A))
        self.assertEqual(gc.read_meta(j[0])['source']['name'], 'voice.ogg')
        self.mock.calls.clear()
        self.mock.updates = [msg_update(2, document={'file_id': 'D', 'file_name': 'report.pdf', 'mime_type': 'application/pdf', 'file_size': 5})]
        self.app.poll_once()
        self.assertEqual(len(gc.user_jobs(self.data, gc.uid_for(USER_A))), 1)
        self.assertEqual(self.mock.of('getFile'), [])
        self.assertIn('处理不了', self.texts()[-1])
        (self.tgapi / 'tok' / 'documents' / 'file_0.m4a').write_bytes(b'v2-different')
        self.mock.updates = [msg_update(3, document={'file_id': 'D2', 'file_name': 'call.AMR', 'mime_type': 'application/octet-stream', 'file_size': 12})]
        self.app.poll_once()
        self.assertEqual(len(gc.user_jobs(self.data, gc.uid_for(USER_A))), 2)

    def test_duplicate_within_window(self):
        self.mock.updates = [audio_update(1)]
        self.app.poll_once()
        src = self.tgapi / 'tok' / 'documents' / 'file_0.m4a'
        src.write_bytes(b'synthetic-audio-' * 100)          # the first one was moved into its job
        self.mock.updates = [audio_update(2, file_id='F2')]
        self.app.poll_once()
        self.assertFalse(src.exists(), 'a duplicate does not stay in the Bot API dir either')
        self.assertEqual(len(gc.user_jobs(self.data, gc.uid_for(USER_A))), 1)
        self.assertEqual(len(list((self.data / 'queue').glob('*.json'))), 1)
        self.assertIn('不会重复', self.texts()[-1])
        # outside the 10 min window it is a new job
        jdir = gc.user_jobs(self.data, gc.uid_for(USER_A))[0]
        meta = gc.read_meta(jdir)
        meta['created_at'] = '2020-01-01T00:00:00Z'
        gc.atomic_write_json(jdir / 'meta.json', meta)
        src.write_bytes(b'synthetic-audio-' * 100)
        self.mock.updates = [audio_update(3, file_id='F3')]
        self.app.poll_once()
        self.assertEqual(len(gc.user_jobs(self.data, gc.uid_for(USER_A))), 2)
        # no leftover half-created dirs
        self.assertEqual(len(list(jdir.parent.iterdir())), 2)

    def test_move_falls_back_to_copy_then_unlink(self):
        src = self.tgapi / 'tok' / 'documents' / 'file_0.m4a'
        real_rename = os.rename

        def cross_device(a, b, *args, **kw):
            if str(a) == str(src):
                raise OSError(18, 'Invalid cross-device link')
            return real_rename(a, b, *args, **kw)
        glaud_app.os.rename = cross_device
        try:
            self.mock.updates = [audio_update(1)]
            self.app.poll_once()
        finally:
            glaud_app.os.rename = real_rename
        jobs = gc.user_jobs(self.data, gc.uid_for(USER_A))
        self.assertEqual((jobs[0] / 'source' / 'meeting.m4a').read_bytes(), b'synthetic-audio-' * 100)
        self.assertEqual(gc.read_meta(jobs[0])['source']['sha256'], hashlib.sha256(b'synthetic-audio-' * 100).hexdigest())
        self.assertFalse(src.exists())

    def test_move_helper_limits(self):
        src, dest = self.tmp / 'in.bin', self.tmp / 'out.bin'
        src.write_bytes(b'x' * 11)
        with self.assertRaises(ValueError):
            glaud_app.move_with_hash(src, dest, 10)
        self.assertTrue(src.exists() and not dest.exists(), 'an oversized file is refused before the move')
        self.assertEqual(glaud_app.move_with_hash(src, dest, 11), (hashlib.sha256(b'x' * 11).hexdigest(), 11))
        self.assertTrue(dest.exists() and not src.exists())
        src.write_bytes(b'y')
        with self.assertRaises(OSError):
            glaud_app.move_with_hash(src, dest, 11)           # never overwrites
        self.assertEqual(dest.read_bytes(), b'x' * 11)
        with self.assertRaises(OSError):
            glaud_app.move_with_hash(self.tmp, self.tmp / 'dir-out', 11)   # regular files only

    def test_refusal_once_per_day(self):
        self.mock.updates = [audio_update(1, tg_id=USER_B), audio_update(2, tg_id=USER_B, file_id='F2'), msg_update(3, tg_id=USER_B, text='/start')]
        self.assertEqual(self.app.poll_once(), 3)
        self.assertEqual(len(self.texts()), 1)
        self.assertIn('受邀', self.texts()[0])
        self.assertEqual(gc.user_jobs(self.data, gc.uid_for(USER_B)), [])
        self.assertEqual(list((self.data / 'queue').glob('*.json')), [])
        self.assertEqual(self.mock.of('getFile'), [])
        # a new day sends one more
        st = self.state()
        st['refusals'][gc.uid_for(USER_B)] = '2020-01-01'
        gc.atomic_write_json(self.data / 'bot-state.json', st)
        self.mock.updates = [msg_update(4, tg_id=USER_B, text='hi')]
        self.app.poll_once()
        self.assertEqual(len(self.texts()), 2)
        self.assertNotIn(str(USER_B), json.dumps(self.state()))

    def test_groups_ignored(self):
        self.mock.updates = [audio_update(1, chat_type='group'), msg_update(2, text='/start', chat_type='supergroup'),
                             msg_update(3, text='/start', chat_type='channel')]
        self.assertEqual(self.app.poll_once(), 3)
        self.assertEqual(self.mock.of('sendMessage'), [])
        self.assertEqual(self.mock.of('getFile'), [])
        self.assertEqual(self.state()['offset'], 4)

    def test_commands(self):
        self.mock.updates = [msg_update(1, text='/start'), msg_update(2, text='/help'), msg_update(3, text='/jobs'),
                             msg_update(4, text='/lang en'), msg_update(5, text='/jobs'), msg_update(6, text='/lang xx')]
        self.app.poll_once()
        t = self.texts()
        self.assertIn('Glaud', t[0])
        kb = self.mock.of('sendMessage')[0]['reply_markup']['inline_keyboard'][0][0]
        self.assertEqual(kb['web_app']['url'], 'https://example.test/glaud/')
        self.assertIn('/jobs', t[1])
        self.assertIn('还没有任务', t[2])
        self.assertEqual(t[3], 'Language set to English.')
        self.assertIn('No jobs yet', t[4])
        self.assertIn('Usage', t[5])
        self.mock.updates = [audio_update(7, lang='zh')]
        self.app.poll_once()
        self.assertIn('Received', self.texts()[-1])  # /lang override beats language_code
        self.mock.updates = [msg_update(8, text='/jobs@glaud_bot')]
        self.app.poll_once()
        self.assertIn('meeting.m4a', self.texts()[-1])

    def test_no_public_url_no_buttons(self):
        self.app = glaud_app.App(self.cfg(self.mock.url, public=''), poll_timeout=0)
        self.mock.updates = [msg_update(1, text='/start')]
        self.app.poll_once()
        self.assertNotIn('reply_markup', self.mock.of('sendMessage')[0])
        self.app.ensure_menu()
        self.assertEqual(self.mock.of('setChatMenuButton'), [])

    def test_path_outside_tgapi_refused(self):
        secret = self.tmp / 'secret.m4a'
        secret.write_bytes(b'secret')
        self.mock.file_paths['EVIL'] = '/var/lib/telegram-bot-api/../../../../' + str(secret).lstrip('/')
        self.mock.file_paths['EVIL2'] = '/etc/passwd'
        self.mock.updates = [audio_update(1, file_id='EVIL'), audio_update(2, file_id='EVIL2')]
        self.app.poll_once()
        self.assertEqual(gc.user_jobs(self.data, gc.uid_for(USER_A)), [])
        self.assertEqual(len(self.texts()), 2)

    def test_getfile_error_and_poison_update(self):
        self.mock.fail['getFile'] = [400]
        self.mock.updates = [audio_update(1), {'update_id': 2, 'message': 'not-a-dict'}, {'update_id': 3, 'weird': 1}, msg_update(4, text='/help')]
        self.assertEqual(self.app.poll_once(), 4)
        self.assertEqual(self.state()['offset'], 5)
        self.assertEqual(gc.user_jobs(self.data, gc.uid_for(USER_A)), [])

    def test_too_large(self):
        m = audio_update(1)
        m['message']['audio']['file_size'] = 3 * 1024 ** 3
        self.mock.updates = [m]
        self.app.poll_once()
        self.assertEqual(self.mock.of('getFile'), [])
        self.assertIn('太大', self.texts()[0])

    def test_menu_button_once(self):
        self.app.ensure_menu()
        self.app.ensure_menu()
        calls = self.mock.of('setChatMenuButton')
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]['menu_button'], {'type': 'web_app', 'text': 'Glaud', 'web_app': {'url': 'https://example.test/glaud/'}})
        app2 = glaud_app.App(self.cfg(self.mock.url), poll_timeout=0)  # idempotent across restarts
        app2.ensure_menu()
        self.assertEqual(len(self.mock.of('setChatMenuButton')), 1)

    def test_callback_answered(self):
        self.mock.updates = [{'update_id': 9, 'callback_query': {'id': 'cb1', 'from': {'id': USER_A}}}]
        self.app.poll_once()
        self.assertEqual(self.mock.of('answerCallbackQuery'), [{'callback_query_id': 'cb1'}])

    def test_logs_do_not_leak(self):
        import contextlib
        import io
        buf = io.StringIO()
        self.mock.updates = [audio_update(1, caption='SECRET-CAPTION-TEXT'), msg_update(2, tg_id=USER_B, text='hello-private'),
                             msg_update(3, text='/lang en')]
        with contextlib.redirect_stderr(buf):
            self.app.poll_once()
            self.app.ensure_menu()
        out = buf.getvalue()
        for bad in ('SECRET-CAPTION-TEXT', 'hello-private', str(USER_A), str(USER_B), TOKEN, 'F1', 'meeting.m4a'):
            self.assertNotIn(bad, out)
        self.assertIn('event=job-created', out)


class TestOffset(BotBase):
    def test_persistence(self):
        self.mock.updates = [msg_update(100, text='/help'), msg_update(101, text='/help')]
        self.app.poll_once()
        self.assertEqual(self.state()['offset'], 102)
        app2 = glaud_app.App(self.cfg(self.mock.url), poll_timeout=0)
        self.mock.calls.clear()
        self.mock.updates = [msg_update(102, text='/help')]
        app2.poll_once()
        self.assertEqual(self.mock.of('getUpdates')[0]['offset'], 102)
        self.assertEqual(self.state()['offset'], 103)

    def test_server_confirms_old_updates(self):
        self.mock.updates = [msg_update(7, text='/help')]
        self.app.poll_once()
        self.mock.updates = [msg_update(7, text='/help'), msg_update(8, text='/help')]
        self.app.poll_once()
        self.assertEqual(len(self.texts()), 2)  # id 7 not processed twice

    def test_corrupt_state_resets(self):
        (self.data / 'bot-state.json').write_text('{not json')
        self.mock.updates = [msg_update(3, text='/help')]
        self.assertEqual(self.app.poll_once(), 1)
        self.assertEqual(self.state()['offset'], 4)

    def test_stale_offset_reset(self):
        gc.atomic_write_json(self.data / 'bot-state.json', {'offset': 10 ** 9, 'refusals': {}})
        self.mock.ignore_offset = True  # server hands out ids lower than the stored offset
        self.mock.updates = [msg_update(5, text='/help'), msg_update(6, text='/help')]
        self.assertEqual(self.app.poll_once(), 2)
        self.assertEqual(self.state()['offset'], 7)
        self.assertEqual(len(self.texts()), 2)
        # a server that keeps re-delivering the same ids must not be reprocessed (the 140/s loop)
        for _ in range(5):
            self.assertEqual(self.app.poll_once(), 0)
        self.assertEqual(len(self.texts()), 2)
        self.assertEqual(self.state()['offset'], 7)

    def test_stale_offset_reset_then_new_ids(self):
        gc.atomic_write_json(self.data / 'bot-state.json', {'offset': 5000})
        self.mock.updates = [msg_update(12, text='/help')]
        self.mock.ignore_offset = True
        self.app.poll_once()
        self.assertEqual(self.state()['offset'], 13)
        self.mock.ignore_offset = False
        self.mock.updates = [msg_update(13, text='/help')]
        self.assertEqual(self.app.poll_once(), 1)
        self.assertEqual(self.state()['offset'], 14)


class TestOutbox(BotBase):
    def test_done_message_and_document(self):
        jid, jdir = self.make_job()
        gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        self.assertEqual(self.app.outbox_once(), 1)
        msgs = self.mock.of('sendMessage')
        self.assertEqual(len(msgs), 1)
        self.assertIn('Short summary text', msgs[0]['text'])
        self.assertIn('meeting.m4a', msgs[0]['text'])
        btn = msgs[0]['reply_markup']['inline_keyboard'][0][0]
        self.assertEqual(btn['web_app']['url'], f'https://example.test/glaud/#/job/{jid}')
        self.assertEqual(len(self.mock.docs), 1)
        d = self.mock.docs[0]
        self.assertEqual(d['document']['filename'], 'transcript.txt')
        self.assertEqual(d['document']['data'], b'SPEAKER_01: hello\nSPEAKER_02: hi\n')
        self.assertEqual(d['chat_id']['data'].decode(), str(USER_A))
        self.assertEqual(list((self.data / 'outbox').glob('*.json')), [])
        self.assertTrue(gc.read_meta(jdir)['notify']['done_sent'])

    def test_done_without_notes_or_url_and_warning(self):
        self.app.public_url = ''
        jid, jdir = self.make_job(notes=False, warnings=['analysis-unavailable'])
        gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        self.app.outbox_once()
        m = self.mock.of('sendMessage')[0]
        self.assertNotIn('reply_markup', m)
        self.assertIn('转写稿见附件', m['text'])
        self.assertIn('笔记暂时无法生成', m['text'])

    def test_transcript_only_done_message(self):
        self.app.notes = False
        words = ('笔记', '纪要', 'AI', 'notes', 'Notes', '风格', 'style', 'key', '暂时无法')
        for lang, want in (('zh', ('时长 01:15', '2 位说话人', '开头预览')), ('en', ('Duration 01:15', 'speakers: 2', 'Preview:'))):
            jid, jdir = self.make_job(notes=False, lang=lang, duration_s=75.4, warnings=['analysis-unavailable'])
            utts = [{'start': 3.0 + 7 * i, 'end': 5.0 + 7 * i, 'speaker': f'SPEAKER_0{1 + i % 2}', 'text': f'synthetic line  {i}'}
                    for i in range(14)]
            (jdir / 'result' / 'utterances.json').write_text(json.dumps(utts), encoding='utf-8')
            gc.atomic_write_json(jdir / 'speakers.json', {'SPEAKER_01': 'Zhang'})
            gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
            self.mock.calls.clear(); self.mock.docs.clear()
            self.assertEqual(self.app.outbox_once(), 1)
            m = self.mock.of('sendMessage')[0]
            for w in want + ('meeting.m4a', '[00:03] Zhang: synthetic line 0', '[00:10] SPEAKER_02: synthetic line 1'):
                self.assertIn(w, m['text'])
            self.assertIn('synthetic line 9', m['text'])
            self.assertNotIn('synthetic line 10', m['text'], 'the first 10 utterances only')
            for w in words:
                self.assertNotIn(w, m['text'])
            self.assertEqual(m['reply_markup']['inline_keyboard'][0][0]['web_app']['url'], f'https://example.test/glaud/#/job/{jid}')
            self.assertEqual(len(self.mock.docs), 1)
        # long utterances: the preview stays within 1500 characters
        jid, jdir = self.make_job(notes=False)
        utts = [{'start': i, 'end': i + 1, 'speaker': 'SPEAKER_01', 'text': 'x' * 400} for i in range(10)]
        (jdir / 'result' / 'utterances.json').write_text(json.dumps(utts), encoding='utf-8')
        preview, n = glaud_app.transcript_preview(jdir)
        self.assertLessEqual(len(preview), 1500)
        self.assertEqual((n, preview.count('\n')), (1, 3))

    def test_transcript_only_texts_never_mention_notes(self):
        self.app.notes = False
        self.mock.updates = [msg_update(1, text='/start'), msg_update(2, text='/help'), msg_update(3, text='/nope'),
                             msg_update(4, text='/start', lang='en'), msg_update(5, text='/lang en'), msg_update(6, text='/help'),
                             audio_update(7, caption='整理成会议纪要')]
        self.app.poll_once()
        texts = self.texts()
        self.assertEqual(len(texts), 7)
        for text in texts:
            for w in ('笔记', '纪要', 'AI', 'notes', 'minutes', '风格', 'style', 'caption', '说明'):
                self.assertNotIn(w, text)
        self.assertIn('转写', texts[0])
        self.assertIn('transcri', texts[3])
        meta = gc.read_meta(gc.user_jobs(self.data, gc.uid_for(USER_A))[0])
        self.assertEqual(meta['ask'], '整理成会议纪要', 'the caption is still stored as the ask')

    def test_done_without_speech_says_so_and_sends_no_empty_document(self):
        for lang, want in (('zh', '没有识别到语音'), ('en', 'No speech was detected')):
            jid, jdir = self.make_job(notes=False, warnings=['no-speech'], lang=lang, speakers=())
            (jdir / 'result' / 'transcript.txt').write_bytes(b'\n')
            gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
            self.mock.calls.clear()
            self.app.notes = lang == 'en'               # the same plain message in both modes
            self.assertEqual(self.app.outbox_once(), 1)
            text = self.mock.of('sendMessage')[0]['text']
            self.assertIn(want, text)
            self.assertNotIn('笔记', text)
            self.assertNotIn('notes', text)
            self.assertNotIn('转写稿见附件', text)
            self.assertNotIn('transcript is attached', text)
            self.assertEqual(self.mock.docs, [])
            self.assertTrue(gc.read_meta(jdir)['notify']['done_sent'])

    def test_failed_texts_for_gpu_busy_and_timeout(self):
        for code, lang, want in (('gpu-busy', 'zh', '服务器一直在忙'), ('gpu-busy', 'en', 'stayed busy'),
                                 ('timeout', 'zh', '处理超时'), ('timeout', 'en', 'timed out')):
            jid, jdir = self.make_job(status='failed', error=code, lang=lang)
            gc.emit(self.data, gc.uid_for(USER_A), jid, 'failed', error=code)
            self.mock.calls.clear()
            self.app.outbox_once()
            self.assertIn(want, self.mock.of('sendMessage')[0]['text'])
        self.assertNotEqual(glaud_app.ERROR_TEXT['zh']['gpu-busy'], glaud_app.ERROR_TEXT['zh']['internal'])
        self.assertEqual(set(glaud_app.ERROR_TEXT['zh']), set(glaud_app.ERROR_TEXT['en']))

    def test_summary_falls_back_to_markdown(self):
        jid, jdir = self.make_job()
        meta = gc.read_meta(jdir)
        meta['notes'][0]['summary'] = ''
        gc.atomic_write_json(jdir / 'meta.json', meta)
        (jdir / 'notes' / 'minutes-1.md').write_text('B' * 9000, encoding='utf-8')
        gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        self.app.outbox_once()
        text = self.mock.of('sendMessage')[0]['text']
        self.assertLessEqual(len(text), 4096)
        self.assertIn('B' * 3500, text)
        self.assertNotIn('B' * 3501, text)

    def test_failed_event(self):
        jid, jdir = self.make_job(status='failed', error='too-long')
        gc.emit(self.data, gc.uid_for(USER_A), jid, 'failed')
        self.app.outbox_once()
        self.assertIn('4 小时', self.mock.of('sendMessage')[0]['text'])
        self.assertEqual(self.mock.docs, [])
        self.assertTrue(gc.read_meta(jdir)['notify']['failed_sent'])

    def test_notes_event_english(self):
        jid, jdir = self.make_job(lang='en')
        meta = gc.read_meta(jdir)
        meta['notes'].append({'file': 'notes/summary-2.md', 'style': 'summary', 'ask': 'x', 'created_at': gc.now_iso(), 'model': 'm', 'summary': 'Second note'})
        gc.atomic_write_json(jdir / 'meta.json', meta)
        gc.emit(self.data, gc.uid_for(USER_A), jid, 'notes', note_file='notes/summary-2.md')
        self.app.outbox_once()
        text = self.mock.of('sendMessage')[0]['text']
        self.assertIn('New notes', text)
        self.assertIn('Second note', text)
        self.assertNotIn('Short summary text', text)
        self.assertEqual(self.mock.docs, [])
        self.assertEqual(gc.read_meta(jdir)['notify']['notes_sent'], 1)

    def test_retry_with_backoff_and_partial_progress(self):
        jid, jdir = self.make_job()
        ev = gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        self.mock.fail['sendMessage'] = [500]
        self.assertEqual(self.app.outbox_once(), 0)
        self.assertTrue(ev.exists())
        self.assertEqual(self.mock.of('sendMessage'), [])
        self.assertEqual(self.app.outbox_once(), 0)  # backing off: no new attempt yet
        st = self.app._ob[ev.name]
        self.assertGreater(st['next'], time.time())
        st['next'] = 0
        self.mock.fail['sendDocument'] = [502]
        self.assertEqual(self.app.outbox_once(), 0)
        self.assertEqual(len(self.mock.of('sendMessage')), 1)
        self.assertTrue(ev.exists())
        st['next'] = 0
        self.assertEqual(self.app.outbox_once(), 1)
        self.assertEqual(len(self.mock.of('sendMessage')), 1)  # message not re-sent on retry
        self.assertEqual(len(self.mock.docs), 1)
        self.assertFalse(ev.exists())

    def test_429_honours_retry_after(self):
        jid, _ = self.make_job()
        ev = gc.emit(self.data, gc.uid_for(USER_A), jid, 'failed')
        self.mock.fail['sendMessage'] = [429]
        self.app.outbox_once()
        self.assertGreaterEqual(self.app._ob[ev.name]['next'] - time.time(), 1.5)

    def test_permanent_failure_and_missing_job_dropped(self):
        jid, jdir = self.make_job()
        ev = gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        self.mock.fail['sendMessage'] = [403, 403]  # first try with button, no 400 fallback for 403
        self.app.outbox_once()
        self.assertFalse(ev.exists())
        self.assertIn('done_dropped', gc.read_meta(jdir)['notify'])
        jid2, jdir2 = self.make_job()
        ev2 = gc.emit(self.data, gc.uid_for(USER_A), jid2, 'done')
        shutil.rmtree(jdir2)
        self.app.outbox_once()
        self.assertFalse(ev2.exists())
        self.assertEqual(self.mock.docs, [])

    def test_button_rejected_falls_back_to_plain(self):
        jid, _ = self.make_job()
        gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        self.mock.fail['sendMessage'] = [400]
        self.assertEqual(self.app.outbox_once(), 1)
        self.assertEqual(len(self.mock.of('sendMessage')), 1)
        self.assertNotIn('reply_markup', self.mock.of('sendMessage')[0])

    def test_expired_after_24h_dropped(self):
        jid, jdir = self.make_job()
        ev = gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        obj = json.loads(ev.read_text())
        obj['at'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - 25 * 3600))
        ev.write_text(json.dumps(obj))
        self.app.outbox_once()
        self.assertFalse(ev.exists())
        self.assertEqual(self.mock.of('sendMessage'), [])
        self.assertEqual(gc.read_meta(jdir)['notify']['done_dropped'], 'expired')

    def test_malformed_event_dropped(self):
        bad = self.data / 'outbox' / '00000000000000000001-20261117T000000Z-aaaaaa.done.json'
        bad.write_text('{nope')
        weird = self.data / 'outbox' / '00000000000000000002-x.done.json'
        weird.write_text('{"event": "done", "user": "../..", "job_id": "x"}')
        self.app.outbox_once()
        self.assertFalse(bad.exists())
        self.assertFalse(weird.exists())


class TestRealThreads(BotBase):
    """Smoke test of run(): all three threads up, graceful stop."""

    def test_run_and_stop(self):
        self.app.cfg['http_port'] = 0
        self.app.poll_timeout = 0
        self.mock.updates = [msg_update(1, text='/help')]
        jid, _ = self.make_job()
        gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
        t = threading.Thread(target=self.app.run, daemon=True)
        t.start()
        deadline = time.time() + 10
        while time.time() < deadline and not (self.mock.of('sendDocument') and self.mock.of('setChatMenuButton') and self.mock.of('sendMessage')):
            time.sleep(0.1)
        self.assertTrue(self.mock.of('setChatMenuButton'))
        self.assertTrue(self.mock.docs)
        port = self.app.server.server_address[1]
        self.assertEqual(ApiClient(port).j('GET', '/glaud/api/me', init=make_init_data())[0], 200)
        self.app.stop.set()
        t.join(10)
        self.assertFalse(t.is_alive())


LANGS7 = ('zh', 'en', 'ja', 'ko', 'fr', 'es', 'de')


def _placeholders(text):
    import string
    return sorted(f for _, f, _, _ in string.Formatter().parse(text) if f is not None)


class TestLanguages(unittest.TestCase):
    """Seven languages: zh, en, ja, ko, fr, es, de."""

    def test_text_tables_have_zh_keys_and_placeholders(self):
        for table in ('TEXT', 'ERROR_TEXT', 'STATUS_LABEL'):
            tab = getattr(glaud_app, table)
            self.assertEqual(tuple(tab), LANGS7, table)
            for lang in LANGS7:
                self.assertEqual(set(tab[lang]), set(tab['zh']), (table, lang))
                for key, value in tab[lang].items():
                    self.assertIsInstance(value, str)
                    self.assertTrue(value.strip(), (table, lang, key))
                    self.assertEqual(_placeholders(value), _placeholders(tab['zh'][key]), (table, lang, key))

    def test_commands_and_lang_list_in_every_text(self):
        for lang in LANGS7:
            for key in ('welcome', 'help', 'welcome_t', 'help_t', 'lang_usage'):
                text = glaud_app.TEXT[lang][key]
                self.assertIn('/lang zh|en|ja|ko|fr|es|de', text, (lang, key))
            for key in ('welcome', 'welcome_t'):
                self.assertIn('/jobs', glaud_app.TEXT[lang][key])
                self.assertIn('/help', glaud_app.TEXT[lang][key])
                self.assertIn('Glaud', glaud_app.TEXT[lang][key])

    def test_transcript_only_texts_never_mention_notes_in_any_language(self):
        banned = {'zh': ('笔记', '纪要'), 'en': ('notes', 'minutes'), 'ja': ('ノート', '議事録'), 'ko': ('노트', '회의록'),
                  'fr': ('notes', 'compte rendu'), 'es': ('notas', 'acta'), 'de': ('Notiz', 'Protokoll')}
        for lang in LANGS7:
            for key in ('welcome_t', 'help_t', 'done_nonotes', 'warn_no_speech', 'done_meta', 'preview_head'):
                for w in banned[lang]:
                    self.assertNotIn(w, glaud_app.TEXT[lang][key], (lang, key))

    def test_T_falls_back_to_zh(self):
        self.assertEqual(glaud_app.T('xx', 'open_btn'), glaud_app.TEXT['zh']['open_btn'])
        for lang in LANGS7:
            self.assertEqual(glaud_app.T(lang, 'received', name='a', size='1 MB', eta=3),
                             glaud_app.TEXT[lang]['received'].format(name='a', size='1 MB', eta=3))

    def test_normalize_lang(self):
        n = gc.normalize_lang
        for code in LANGS7:
            self.assertEqual(n(code), code)
            self.assertEqual(n(code.upper()), code)
        for raw, want in (('jp', 'ja'), ('kr', 'ko'), ('cn', 'zh'), ('JP', 'ja'), ('zh-CN', 'zh'), ('zh-TW', 'zh'), ('zh_hans', 'zh'),
                          ('en-GB', 'en'), ('pt-BR', None), ('fr-CA', 'fr'), ('es-419', 'es'), ('de-AT', 'de'), ('ja-JP', 'ja'),
                          ('ko-KR', 'ko'), ('jp-JP', 'ja'), ('xx', None), ('', None), ('e', None), ('english', None),
                          ('en us', None), ('zh|en', None), ('-zh', None), ('zh-', None), (None, None), (5, None)):
            self.assertEqual(n(raw), want, raw)

    def test_lang_from_telegram(self):
        f = gc.lang_from_telegram
        for code, want in (('zh', 'zh'), ('zh-hans', 'zh'), ('zh-CN', 'zh'), ('en', 'en'), ('en-GB', 'en'), ('ja', 'ja'), ('ko', 'ko'),
                           ('fr', 'fr'), ('es', 'es'), ('de', 'de'), ('FR', 'fr'),
                           (None, 'zh'), ('', 'zh'), ('  ', 'zh'),
                           ('pt-br', 'en'), ('ru', 'en'), ('ar', 'en'), ('it', 'en'), ('jp', 'ja'), ('et', 'en'), ('xx', 'en')):
            self.assertEqual(f(code), want, code)

    def test_new_meta_accepts_all_languages(self):
        for lang in LANGS7 + ('xx', 'jp', None):
            meta = gc.new_meta(job_id=gc.new_job_id(), uid=gc.uid_for(1), chat_id=1, lang=lang, ask=None, style='auto',
                               source={'name': 'a.m4a', 'file': 'source/a.m4a', 'bytes': 1, 'sha256': 'ab' * 32, 'kind': 'audio',
                                       'mime': 'audio/mp4', 'received_at': gc.now_iso()})
            self.assertEqual(meta['lang'], lang if lang in LANGS7 else 'zh')


class TestLanguageBot(BotBase):
    def user_lang(self, code=None):
        return self.app.user_lang(gc.uid_for(USER_A), code)

    def test_user_lang_defaults_and_stored_choice(self):
        self.assertEqual(self.user_lang(None), 'zh')
        self.assertEqual(self.user_lang('ko'), 'ko')
        self.assertEqual(self.user_lang('pt-BR'), 'en')
        self.assertEqual(self.user_lang('zh-hans'), 'zh')
        for lang in LANGS7:
            self.app.update_state(lambda st, lang=lang: st['lang'].__setitem__(gc.uid_for(USER_A), lang))
            self.assertEqual(self.user_lang('en'), lang)          # a stored choice beats language_code
        self.app.update_state(lambda st: st['lang'].__setitem__(gc.uid_for(USER_A), 'tlh'))
        self.assertEqual(self.user_lang('de'), 'de')              # an unknown stored value is ignored

    def test_lang_command_aliases_and_usage(self):
        cases = (('/lang ja', 'ja'), ('/lang jp', 'ja'), ('/lang KR', 'ko'), ('/lang cn', 'zh'), ('/lang zh-CN', 'zh'),
                 ('/lang zh-TW', 'zh'), ('/lang en-GB', 'en'), ('/lang fr_FR', 'fr'), ('/lang es-419', 'es'), ('/lang de', 'de'),
                 ('/lang@glaud_bot ko', 'ko'))
        for i, (text, want) in enumerate(cases, 1):
            self.mock.updates = [msg_update(i, text=text)]
            self.app.poll_once()
            self.assertEqual(self.texts()[-1], glaud_app.TEXT[want]['lang_set'], text)
            self.assertEqual(self.state()['lang'][gc.uid_for(USER_A)], want, text)
        self.mock.updates = [msg_update(50, text='/lang de')]
        self.app.poll_once()
        n = len(self.texts())
        for j, text in enumerate(('/lang', '/lang xx', '/lang pt-BR', '/lang english', '/lang ja ko'), 100):
            self.mock.updates = [msg_update(j, text=text)]
            self.app.poll_once()
            self.assertEqual(self.texts()[-1], glaud_app.TEXT['de']['lang_usage'], text)
            self.assertEqual(self.state()['lang'][gc.uid_for(USER_A)], 'de')
        self.assertEqual(len(self.texts()), n + 5)

    def test_every_language_start_help_jobs(self):
        for i, lang in enumerate(LANGS7, 1):
            self.mock.updates = [msg_update(i * 10, text='/lang ' + lang), msg_update(i * 10 + 1, text='/start'),
                                 msg_update(i * 10 + 2, text='/help'), msg_update(i * 10 + 3, text='/jobs')]
            self.app.poll_once()
            t = self.texts()[-4:]
            self.assertEqual(t[0], glaud_app.TEXT[lang]['lang_set'])
            self.assertEqual(t[1], glaud_app.TEXT[lang]['welcome'])
            self.assertEqual(t[2], glaud_app.TEXT[lang]['help'])
            self.assertEqual(t[3], glaud_app.TEXT[lang]['jobs_none'])
            kb = self.mock.of('sendMessage')[-3]['reply_markup']['inline_keyboard'][0][0]
            self.assertEqual(kb['text'], glaud_app.TEXT[lang]['open_btn'])

    def test_notification_texts_in_every_language(self):
        for lang in LANGS7:
            jid, jdir = self.make_job(notes=False, lang=lang, duration_s=75.4, warnings=['analysis-unavailable'])
            gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
            self.mock.calls.clear()
            self.app.notes = False
            self.assertEqual(self.app.outbox_once(), 1)
            text = self.mock.of('sendMessage')[0]['text']
            self.assertIn(glaud_app.TEXT[lang]['done_meta'].format(dur='01:15', n=2), text, lang)
            self.assertIn(glaud_app.TEXT[lang]['done_head'].format(name='meeting.m4a'), text, lang)
        for code in glaud_app.ERROR_TEXT['zh']:
            for lang in LANGS7:
                jid, jdir = self.make_job(status='failed', error=code, lang=lang)
                gc.emit(self.data, gc.uid_for(USER_A), jid, 'failed', error=code)
                self.mock.calls.clear()
                self.app.outbox_once()
                self.assertIn(glaud_app.ERROR_TEXT[lang][code], self.mock.of('sendMessage')[0]['text'], (lang, code))

    def test_no_speech_in_every_language(self):
        for lang in LANGS7:
            jid, jdir = self.make_job(notes=False, warnings=['no-speech'], lang=lang, speakers=())
            (jdir / 'result' / 'transcript.txt').write_bytes(b'\n')
            gc.emit(self.data, gc.uid_for(USER_A), jid, 'done')
            self.mock.calls.clear()
            self.assertEqual(self.app.outbox_once(), 1)
            self.assertIn(glaud_app.TEXT[lang]['warn_no_speech'], self.mock.of('sendMessage')[0]['text'], lang)

    def test_new_job_stores_user_language(self):
        self.mock.updates = [audio_update(1, lang='ja')]
        self.app.poll_once()
        self.assertEqual([gc.read_meta(p)['lang'] for p in gc.user_jobs(self.data, gc.uid_for(USER_A))], ['ja'])

    def test_refusal_in_every_language(self):
        for i, lang in enumerate(LANGS7):
            tg = USER_B + 1000 + i                      # the refusal is sent once per user and day
            self.app.update_state(lambda st, lang=lang, tg=tg: st['lang'].__setitem__(gc.uid_for(tg), lang))
            self.mock.updates = [msg_update(200 + i, tg_id=tg, text='/start')]
            self.app.poll_once()
            self.assertEqual(self.texts()[-1], glaud_app.TEXT[lang]['refusal'], lang)


class TestStaticLanguages(unittest.TestCase):
    STATIC = HERE.parent / 'app' / 'static'

    def node(self):
        import shutil as sh
        node = sh.which('node')
        if not node:
            self.skipTest('node not available')
        return node

    def run_node(self, script):
        import subprocess
        out = subprocess.run([self.node(), '-e', script], capture_output=True, timeout=30, check=True)
        return json.loads(out.stdout.decode('utf-8'))

    def js_dictionary(self):
        import re
        src = (self.STATIC / 'app.js').read_text(encoding='utf-8')
        m = re.search(r'  var T = (\{.*?\n  \});\n', src, re.S)
        self.assertTrue(m, 'T dictionary not found in app.js')
        return self.run_node('console.log(JSON.stringify(' + m.group(1) + '))'), src

    def test_T_has_seven_languages_with_identical_keys_and_placeholders(self):
        import re
        T, _ = self.js_dictionary()
        self.assertEqual(list(T), list(LANGS7))
        for lang in LANGS7:
            self.assertEqual(set(T[lang]), set(T['zh']), lang)
            for key, value in T[lang].items():
                self.assertTrue(isinstance(value, str) and value.strip(), (lang, key))
                self.assertEqual(sorted(re.findall(r'\{(\w+)\}', value)), sorted(re.findall(r'\{(\w+)\}', T['zh'][key])), (lang, key))
            for code in ('zh', 'en', 'ja', 'ko', 'fr', 'es', 'de', 'yue', 'mixed'):
                self.assertIn('lang_' + code, T[lang])

    def test_js_language_wiring(self):
        import re
        _, src = self.js_dictionary()
        self.assertIn("var LANGS = ['zh', 'en', 'ja', 'ko', 'fr', 'es', 'de'];", src)
        for name in ('中文', 'English', '日本語', '한국어', 'Français', 'Español', 'Deutsch'):
            self.assertIn(name, src)
        for loc in ('zh-CN', 'en-GB', 'ja-JP', 'ko-KR', 'fr-FR', 'es-ES', 'de-DE'):
            self.assertIn("'" + loc + "'", src)
        self.assertIn('document.documentElement.lang = S.lang;', src)
        self.assertNotIn('lang_toggle', src)
        html = (self.STATIC / 'index.html').read_text(encoding='utf-8')
        self.assertTrue(re.search(r'<select id="lang"[^>]*aria-label="[^"]+"', html))

    def test_js_language_functions_behave_like_the_bot(self):
        import re
        src = (self.STATIC / 'app.js').read_text(encoding='utf-8')
        m = re.search(r"  var LANGS = .*?(?=\n  // -{10,} strings)", src, re.S)
        self.assertTrue(m)
        cases = ['zh', 'zh-CN', 'zh_hans', 'EN-gb', 'jp', 'kr', 'cn', 'ja-JP', 'ko', 'fr-CA', 'es-419', 'de', 'pt-BR', 'xx', '', None, 'et', 'ru']
        script = (m.group(0) + '\nvar cases = ' + json.dumps(cases)
                  + ';\nconsole.log(JSON.stringify(cases.map(function (c) { return [normLang(c), langFromTelegram(c)]; })));')
        got = self.run_node(script)
        for case, (norm, tg) in zip(cases, got):
            self.assertEqual(norm, gc.normalize_lang(case), case)
            self.assertEqual(tg, gc.lang_from_telegram(case), case)


if __name__ == '__main__':
    unittest.main()
