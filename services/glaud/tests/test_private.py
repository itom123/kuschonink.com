"""Invitation admission, signed email identities, storage lifecycle and persistent habits."""
import base64
import json
import os
import shutil
import sys
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

import test_app as f
from glaud_members import Members, verify_email_proof
from glaud_retention import cleanup, check_storage, storage_usage, StorageError

try:
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding, rsa
    CRYPTO = True
except ImportError:
    CRYPTO = False

ORIGIN = {'Origin': 'https://kuschonink.com', 'X-Glaud-Request': '1'}


def iso(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


@unittest.skipUnless(CRYPTO, 'cryptography is required for email proof verification')
class TestPrivateAccounts(f.TmpMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.pem = self.tmp / 'email-public.pem'
        self.pem.write_bytes(self.key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
        self.owner_uid, self.other_uid = f.gc.uid_for(f.USER_A), f.gc.uid_for(f.USER_B)
        self.members = Members(self.data, 3)
        f.gc.atomic_write_json(self.members.path, {'schema': 'glaud-members/v1', 'members': {
            self.owner_uid: {'email': 'owner@example.test', 'telegram_id': f.USER_A, 'name': 'Owner', 'admin': True, 'active': True},
            self.other_uid: {'email': 'member@example.test', 'name': 'Member', 'admin': False, 'active': True}}})
        cfg = self.cfg(notes=False)
        cfg.update({'invite_only': True, 'email_public_key': self.pem})
        self.app = f.glaud_app.App(cfg)
        self.server = self.app.make_server('127.0.0.1', 0)
        threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': .02}, daemon=True).start()
        self.addCleanup(self.server.server_close); self.addCleanup(self.server.shutdown)
        self.client = f.ApiClient(self.server.server_address[1])

    def proof(self, email='owner@example.test', purpose='session', expired=False, key=None):
        now = int(time.time()) - (1000 if expired else 0)
        content = {'iss': 'glaud-email', 'aud': 'glaud-api', 'purpose': purpose, 'email': email, 'iat': now, 'exp': now + 60}
        payload = base64.urlsafe_b64encode(json.dumps(content).encode()).rstrip(b'=')
        signature = (key or self.key).sign(payload, padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32), hashes.SHA256())
        return payload.decode() + '.' + base64.urlsafe_b64encode(signature).rstrip(b'=').decode()

    def headers(self, email='owner@example.test', **kw):
        return {**ORIGIN, 'X-Glaud-Email-Proof': self.proof(email, **kw)}

    def test_only_the_pinned_key_and_correct_proof_purpose_are_accepted(self):
        self.assertEqual(self.client.j('GET', '/glaud/api/me', headers=self.headers())[0], 200)
        self.assertEqual(self.client.j('GET', '/glaud/api/me', headers=self.headers(purpose='admission'))[0], 401)
        self.assertEqual(self.client.j('GET', '/glaud/api/me', headers=self.headers(expired=True))[0], 401)
        wrong = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.assertEqual(self.client.j('GET', '/glaud/api/me', headers=self.headers(key=wrong))[0], 401)
        self.assertEqual(self.client.j('GET', '/glaud/api/me', headers=self.headers('unlisted@example.test'))[0], 401)
        self.assertEqual(self.client.j('GET', '/glaud/api/me', headers={'X-Glaud-Email-Proof': 'forged'})[0], 401)

    def test_admission_checks_are_private_and_unlisted_addresses_are_refused(self):
        path = '/glaud/api/auth/email/eligible'
        self.assertEqual(self.client.j('POST', path, {}, headers=ORIGIN)[0], 401)
        self.assertEqual(self.client.j('POST', path, {}, headers=self.headers(purpose='admission')), (200, {'allowed': True}))
        self.assertEqual(self.client.j('POST', path, {}, headers=self.headers('other@example.test', purpose='admission')), (200, {'allowed': False}))

    def test_automatic_clawhub_admission_is_disabled_and_revocation_is_immediate(self):
        self.allow(f.USER_A, f.USER_B, 987654321)
        self.assertTrue(self.app.is_allowed(f.USER_A))
        self.assertFalse(self.app.is_allowed(f.USER_B))
        self.assertFalse(self.app.is_allowed(987654321))
        self.assertEqual(self.client.j('GET', '/glaud/api/me', headers=self.headers('member@example.test'))[0], 200)
        actor = self.members.get(self.owner_uid)
        self.members.save_member(actor, {'uid': self.other_uid, 'active': False})
        self.assertEqual(self.client.j('GET', '/glaud/api/me', headers=self.headers('member@example.test'))[0], 401)

    def test_accounts_cannot_cross_recording_or_preference_boundaries(self):
        job, _ = self.make_job(tg_id=f.USER_A, notes=False)
        self.assertEqual(self.client.j('GET', '/glaud/api/jobs/' + job, headers=self.headers('member@example.test'))[0], 404)
        self.assertEqual(self.client.j('POST', '/glaud/api/preferences', {'language': 'zh', 'export_format': 'docx'}, headers=self.headers())[0], 200)
        self.assertEqual(self.client.j('GET', '/glaud/api/preferences', headers=self.headers('member@example.test'))[1]['language'], None)
        self.assertEqual(self.client.j('POST', '/glaud/api/preferences', {'uid': self.other_uid, 'language': 'en'}, headers=self.headers())[0], 400)
        self.assertEqual(self.client.j('POST', '/glaud/api/preferences', {'language': 'en'}, headers={'X-Glaud-Email-Proof': self.proof()})[0], 403)

    def test_invitation_cap_admin_boundary_and_immutable_identity(self):
        self.assertEqual(self.client.j('GET', '/glaud/api/members', headers=self.headers('member@example.test'))[0], 403)
        self.assertEqual(self.client.j('POST', '/glaud/api/members', {'email': 'third@example.test', 'name': 'Third'}, headers=self.headers())[0], 200)
        self.assertEqual(self.client.j('POST', '/glaud/api/members', {'email': 'fourth@example.test'}, headers=self.headers())[0], 409)
        self.assertEqual(self.client.j('POST', '/glaud/api/members', {'uid': self.other_uid, 'email': 'different@example.test'}, headers=self.headers())[0], 409)
        self.assertEqual(self.client.j('POST', '/glaud/api/members', {'uid': self.owner_uid, 'active': False}, headers=self.headers())[0], 409)

    def test_browser_shell_has_no_telegram_dependency_and_native_accounts_can_upload(self):
        _, _, direct = self.client.req('GET', '/glaud/')
        _, _, browser = self.client.req('GET', '/glaud/', headers={'X-Glaud-Browser': '1'})
        self.assertIn(b'telegram.org/js/telegram-web-app.js', direct)
        self.assertNotIn(b'telegram.org/js/telegram-web-app.js', browser)
        response = self.client.j('POST', '/glaud/api/uploads', {'name': 'example.wav', 'size': 4}, headers=self.headers('member@example.test'))
        self.assertEqual(response[0], 201)
        upload = response[1]['upload_id']
        self.assertEqual(self.client.j('PUT', '/glaud/api/uploads/' + upload, raw=b'test', headers={**self.headers('member@example.test'), 'X-Upload-Offset': '0'})[0], 200)
        status, result = self.client.j('POST', '/glaud/api/uploads/' + upload + '/complete', {}, headers=self.headers('member@example.test'))
        self.assertEqual(status, 202)
        self.assertTrue(f.gc.job_dir(self.data, self.other_uid, result['job_id']).is_dir())


@unittest.skipIf(sys.platform == 'win32', 'recording lifecycle uses POSIX rename/unlink and real flock; exercised on Linux')
class TestRecordingLifecycle(f.TmpMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.now = int(time.time())
        self.config = self.cfg(notes=False)
        self.members = Members(self.data)
        self.uid = f.gc.uid_for(f.USER_A)
        self.members.save_preferences(self.uid, {'language': 'zh', 'export_format': 'docx'})
        self.members.remember_speakers(self.uid, ['Reader'])

    def job(self, days, status='done'):
        identifier, directory = self.make_job(status=status, notes=False, finished_at=iso(self.now - days * 86400))
        (directory / 'source' / 'meeting.m4a').write_bytes(b'synthetic audio')
        return identifier, directory

    def test_cleanup_removes_old_files_but_preserves_habits_and_members(self):
        _, audio = self.job(8)
        _, old = self.job(31)
        _, recent = self.job(1)
        report = cleanup(self.config, now=self.now)
        self.assertEqual((report['jobs'], report['source_files']), (1, 1))
        self.assertFalse(old.exists())
        self.assertFalse((audio / 'source/meeting.m4a').exists())
        self.assertTrue((audio / 'result/utterances.json').exists())
        self.assertTrue((recent / 'source/meeting.m4a').exists())
        self.assertEqual(self.members.preferences(self.uid), {'language': 'zh', 'export_format': 'docx', 'speaker_names': ['Reader']})

    def test_dry_run_is_read_only_and_active_or_claimed_jobs_are_preserved(self):
        _, old = self.job(31)
        _, active = self.job(40, 'transcribing')
        queued, pending = self.job(40)
        f.gc.enqueue(self.data, self.uid, queued, 'analyze')
        before = {str(p): p.read_bytes() for p in self.data.rglob('*') if p.is_file()}
        self.assertEqual(cleanup(self.config, dry_run=True, now=self.now)['jobs'], 1)
        after = {str(p): p.read_bytes() for p in self.data.rglob('*') if p.is_file()}
        self.assertEqual(before, after)
        cleanup(self.config, now=self.now)
        self.assertFalse(old.exists()); self.assertTrue(active.exists()); self.assertTrue(pending.exists())

    def test_active_locks_and_expired_upload_parts(self):
        _, old = self.job(31)
        import fcntl
        with open(old / '.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(cleanup(self.config, now=self.now)['jobs'], 0)
        directory = self.data / 'web-uploads' / self.uid / ('a' * 32)
        directory.mkdir(parents=True)
        (directory / 'source.part').write_bytes(b'partial')
        f.gc.atomic_write_json(directory / 'meta.json', {'expires': self.now - 1, 'size': 7})
        report = cleanup(self.config, now=self.now)
        self.assertEqual((report['jobs'], report['uploads']), (1, 1))
        self.assertFalse(directory.exists())

    def test_cleanup_never_follows_source_symlinks(self):
        _, job = self.job(8)
        shutil.rmtree(job / 'source')
        outside = self.tmp / 'private-archive'; outside.mkdir(); (outside / 'keep.txt').write_text('keep')
        (job / 'source').symlink_to(outside, target_is_directory=True)
        report = cleanup(self.config, now=self.now)
        self.assertEqual(report['skipped_unsafe'], 1)
        self.assertEqual((outside / 'keep.txt').read_text(), 'keep')


class TestStorageBudgets(f.TmpMixin, unittest.TestCase):
    def test_account_and_global_quota_include_unfinished_reservations(self):
        cfg = self.cfg(notes=False); uid = f.gc.uid_for(f.USER_A)
        directory = self.data / 'web-uploads' / uid / ('a' * 32); directory.mkdir(parents=True)
        (directory / 'source.part').write_bytes(b'1234')
        f.gc.atomic_write_json(directory / 'meta.json', {'size': 1000, 'completed': False})
        self.assertEqual(storage_usage(self.data)['reserved'][uid], 1000)
        cfg['user_storage_bytes'] = 1100
        with self.assertRaises(StorageError) as error: check_storage(cfg, uid, 200)
        self.assertEqual(error.exception.code, 'account-storage-full')
        cfg['user_storage_bytes'] = 100000; cfg['total_storage_bytes'] = 1100
        with self.assertRaises(StorageError) as error: check_storage(cfg, uid, 200)
        self.assertEqual(error.exception.code, 'storage-full')

    def test_saved_recording_count_is_bounded(self):
        self.make_job(notes=False)
        cfg = self.cfg(notes=False); cfg['max_saved_jobs'] = 1
        with self.assertRaises(StorageError) as error: check_storage(cfg, f.gc.uid_for(f.USER_A), 1)
        self.assertEqual(error.exception.code, 'recording-limit')


if __name__ == '__main__':
    unittest.main()
