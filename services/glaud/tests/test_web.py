"""Browser authentication and upload security, using synthetic accounts and files."""
import hashlib
import json
import threading
import unittest
from unittest.mock import patch
import test_app as f
from glaud_web import PENDING_COOKIE, SESSION_COOKIE, digest

ORIGIN = {'Origin': 'https://kuschonink.com', 'X-Glaud-Request': '1'}


class TestBrowser(f.TmpMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.allow(f.USER_A, f.USER_B)
        self.app = f.glaud_app.App(self.cfg(notes=False))
        self.srv = self.app.make_server('127.0.0.1', 0)
        threading.Thread(target=self.srv.serve_forever, kwargs={'poll_interval': .02}, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.c = f.ApiClient(self.srv.server_address[1])

    def start(self):
        status, headers, raw = self.c.req('POST', '/glaud/api/auth/start', {}, headers=ORIGIN)
        self.assertEqual(status, 200)
        self.assertIn('Secure; HttpOnly; SameSite=Lax', headers['set-cookie'])
        data = json.loads(raw)
        return data, headers['set-cookie'].split(';')[0]

    def callback(self, nonce, user=f.USER_A, private=True):
        return {'data': 'glaudweb:' + nonce, 'from': {'id': user, 'language_code': 'en'},
                'message': {'chat': {'id': user, 'type': 'private' if private else 'group'}}}

    def sign_in(self, user=f.USER_A):
        data, pending = self.start()
        nonce = data['url'].split('web_')[1]
        self.assertTrue(self.app.browser.approve(self.callback(nonce, user)))
        status, headers, _ = self.c.req('POST', '/glaud/api/auth/finish', {}, headers={**ORIGIN, 'Cookie': pending})
        self.assertEqual(status, 200)
        return headers['set-cookie'].split(';')[0]

    def test_explicit_approval_browser_binding_and_one_use(self):
        data, pending = self.start()
        self.assertEqual(len(data['code']), 6)
        self.assertEqual(self.c.j('POST', '/glaud/api/auth/finish', {}, headers={**ORIGIN, 'Cookie': pending}), (202, {'status': 'pending'}))
        self.assertEqual(self.c.j('POST', '/glaud/api/auth/finish', {}, headers=ORIGIN)[0], 410)
        nonce = data['url'].split('web_')[1]
        self.assertFalse(self.app.browser.approve(self.callback(nonce, user=987654321)))
        self.assertFalse(self.app.browser.approve(self.callback(nonce, private=False)))
        self.assertTrue(self.app.browser.approve(self.callback(nonce)))
        self.assertFalse(self.app.browser.approve(self.callback(nonce)))
        status, headers, _ = self.c.req('POST', '/glaud/api/auth/finish', {}, headers={**ORIGIN, 'Cookie': pending})
        self.assertEqual(status, 200)
        self.assertEqual(self.c.j('POST', '/glaud/api/auth/finish', {}, headers={**ORIGIN, 'Cookie': pending})[0], 410)
        cookie = headers['set-cookie'].split(';')[0]
        self.assertEqual(self.c.j('GET', '/glaud/api/me', headers={'Cookie': cookie})[0], 200)

    def test_csrf_and_forged_cookies(self):
        self.assertEqual(self.c.j('POST', '/glaud/api/auth/start', {})[0], 403)
        self.assertEqual(self.c.j('POST', '/glaud/api/auth/start', {}, headers={**ORIGIN, 'Origin': 'https://evil.test'})[0], 403)
        fake = SESSION_COOKIE + '=' + 'a' * 64
        self.assertEqual(self.c.j('GET', '/glaud/api/jobs', headers={'Cookie': fake})[0], 401)
        cookie = self.sign_in()
        self.assertEqual(self.c.j('POST', '/glaud/api/uploads', {'name': 'x.wav', 'size': 1}, headers={'Cookie': cookie})[0], 403)

    def test_expiry_revocation_and_logout(self):
        cookie = self.sign_in()
        self.assertEqual(self.c.j('POST', '/glaud/api/auth/logout', {}, headers={**ORIGIN, 'Cookie': cookie})[0], 200)
        self.assertEqual(self.c.j('GET', '/glaud/api/me', headers={'Cookie': cookie})[0], 401)
        cookie = self.sign_in()
        self.allow(f.USER_B)
        self.assertEqual(self.c.j('GET', '/glaud/api/me', headers={'Cookie': cookie})[0], 401)
        self.allow(f.USER_A, f.USER_B)
        state = self.app.browser.state()
        state['sessions'][digest(cookie.split('=')[1])]['expires'] = 1
        self.app.browser.save(state)
        self.assertEqual(self.c.j('GET', '/glaud/api/me', headers={'Cookie': cookie})[0], 401)

    def test_account_isolation(self):
        a, b = self.sign_in(), self.sign_in(f.USER_B)
        job_id, _ = self.make_job(notes=False)
        self.assertEqual(self.c.j('GET', '/glaud/api/jobs/' + job_id, headers={'Cookie': a})[0], 200)
        self.assertEqual(self.c.j('GET', '/glaud/api/jobs/' + job_id, headers={'Cookie': b})[0], 404)
        self.assertEqual(self.c.j('GET', '/glaud/api/jobs', headers={'X-Glaud-Web-Cookie': a})[0], 200)

    def create_upload(self, size=8, name='test.wav'):
        status, data = self.c.j('POST', '/glaud/api/uploads', {'name': name, 'size': size}, init=f.make_init_data(), headers=ORIGIN)
        self.assertEqual(status, 201)
        return data['upload_id']

    def put(self, upload_id, raw, offset, user=f.USER_A):
        return self.c.j('PUT', '/glaud/api/uploads/' + upload_id, raw=raw,
                        init=f.make_init_data(user_id=user), headers={**ORIGIN, 'X-Upload-Offset': str(offset)})

    def test_upload_offset_isolation_complete_and_deduplication(self):
        upload = self.create_upload()
        self.assertEqual(self.put(upload, b'abc', 0), (200, {'offset': 3}))
        self.assertEqual(self.put(upload, b'abc', 0)[0], 409)
        self.assertEqual(self.put(upload, b'abc', 3, user=f.USER_B)[0], 410)
        self.assertEqual(self.c.j('POST', '/glaud/api/uploads/' + upload + '/complete', {}, init=f.make_init_data(), headers=ORIGIN)[0], 409)
        self.assertEqual(self.put(upload, b'defgh', 3), (200, {'offset': 8}))
        status, data = self.c.j('POST', '/glaud/api/uploads/' + upload + '/complete', {}, init=f.make_init_data(), headers=ORIGIN)
        self.assertEqual(status, 202)
        job_id = data['job_id']
        job = f.gc.job_dir(self.data, f.gc.uid_for(f.USER_A), job_id)
        meta = f.gc.read_meta(job)
        self.assertTrue(meta['notify']['web_only'])
        self.assertEqual(meta['source']['sha256'], hashlib.sha256(b'abcdefgh').hexdigest())
        self.assertEqual((job / 'source/test.wav').read_bytes(), b'abcdefgh')
        self.assertEqual(self.c.j('POST', '/glaud/api/uploads/' + upload + '/complete', {}, init=f.make_init_data(), headers=ORIGIN), (200, {'job_id': job_id}))
        second = self.create_upload()
        self.put(second, b'abcdefgh', 0)
        self.assertEqual(self.c.j('POST', '/glaud/api/uploads/' + second + '/complete', {}, init=f.make_init_data(), headers=ORIGIN)[1]['job_id'], job_id)
        self.assertEqual(len(list((self.data / 'queue').glob('*.json'))), 1)

    def test_upload_validation_and_limits(self):
        for body, code in [({'name': '../private.exe', 'size': 1}, 400), ({'name': 'a.wav', 'size': 0}, 413),
                           ({'name': 'a.wav', 'size': 3 * 1024**3}, 413), ({'name': 'a.wav', 'size': True}, 413)]:
            self.assertEqual(self.c.j('POST', '/glaud/api/uploads', body, init=f.make_init_data(), headers=ORIGIN)[0], code)
        self.create_upload()
        self.create_upload()
        self.assertEqual(self.c.j('POST', '/glaud/api/uploads', {'name': 'a.wav', 'size': 1}, init=f.make_init_data(), headers=ORIGIN)[0], 429)

    def test_queue_interruption_resumes_the_same_recording(self):
        upload = self.create_upload()
        self.put(upload, b'abcdefgh', 0)
        with patch.object(f.gc, 'enqueue', side_effect=OSError('synthetic interruption')):
            self.assertEqual(self.c.j('POST', '/glaud/api/uploads/' + upload + '/complete', {}, init=f.make_init_data(), headers=ORIGIN)[0], 500)
        self.assertEqual(len(f.gc.user_jobs(self.data, f.gc.uid_for(f.USER_A))), 1)
        self.assertEqual(self.c.j('POST', '/glaud/api/uploads/' + upload + '/complete', {}, init=f.make_init_data(), headers=ORIGIN)[0], 202)
        self.assertEqual(len(f.gc.user_jobs(self.data, f.gc.uid_for(f.USER_A))), 1)
        self.assertEqual(len(list((self.data / 'queue').glob('*.json'))), 1)

    def test_browser_completion_sends_no_message(self):
        job_id, job = self.make_job(notes=False)
        f.gc.update_meta(job, lambda m: m['notify'].__setitem__('web_only', True))
        self.app._deliver({'event': 'done'}, job, f.gc.read_meta(job), {'steps': set()})


if __name__ == '__main__':
    unittest.main()
