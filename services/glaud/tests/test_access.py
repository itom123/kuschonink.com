import hashlib
import json
import threading
import time
import unittest

import test_app as f
from glaud_access import Access, action_proof
from glaud_members import MemberError, Members
import test_private as private


class TestRequests(f.TmpMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.members = Members(self.data, 1)
        self.access = Access(self.members)
        self.uid = f.gc.uid_for(f.USER_A)
        f.gc.atomic_write_json(self.members.path, {'members': {self.uid: {'email': 'owner@example.test', 'active': True, 'admin': True}}})

    def submit(self, email='applicant@example.test'):
        return self.access.change('submit', {'email': email, 'name': 'Applicant', 'reason': 'Study'}, email)

    def request(self):
        return self.access.overview()['requests'][0]

    def test_capacity_is_explicit_and_approval_is_idempotent(self):
        self.assertEqual(self.submit()['status'], 'pending')
        self.submit()
        self.assertEqual(len(self.access.overview()['requests']), 1)
        rid = self.request()['id']
        with self.assertRaises(MemberError) as error:
            self.access.change('decision', {'id': rid, 'decision': 'approve'})
        self.assertEqual(error.exception.code, 'member-limit')
        self.assertEqual(self.request()['status'], 'pending')
        self.access.change('capacity', {'limit': 2})
        self.access.change('decision', {'id': rid, 'decision': 'approve'})
        self.access.change('decision', {'id': rid, 'decision': 'approve'})
        members = self.members.listing()['members']
        self.assertEqual(len(members), 2)
        self.assertFalse(next(m for m in members if m['email'] == 'applicant@example.test')['admin'])
        with self.assertRaises(MemberError):
            self.access.change('capacity', {'limit': 1})

    def test_delivery_is_leased_and_retry_does_not_duplicate_membership(self):
        self.submit(); rid = self.request()['id']
        self.access.change('capacity', {'limit': 2})
        self.access.change('decision', {'id': rid, 'decision': 'approve'})
        claim = self.access.change('delivery-claim', {'id': rid})
        self.assertTrue(claim['send'])
        self.assertFalse(self.access.change('delivery-claim', {'id': rid})['send'])
        self.assertNotIn('delivery_claim', self.request())
        self.access.change('delivery-result', {'id': rid, 'claim': claim['claim'], 'ok': False})
        retry = self.access.change('delivery-claim', {'id': rid})
        self.access.change('delivery-result', {'id': rid, 'claim': retry['claim'], 'ok': True})
        self.assertFalse(self.access.change('delivery-claim', {'id': rid})['send'])
        self.assertEqual(self.request()['notification'], 'sent')
        self.assertEqual(len(self.members.listing()['members']), 2)

    def test_rejection_never_claims_an_email_and_verified_identity_is_required(self):
        self.submit(); rid = self.request()['id']
        self.access.change('decision', {'id': rid, 'decision': 'reject'})
        self.assertEqual(self.submit()['status'], 'rejected')
        with self.assertRaises(MemberError):
            self.access.change('delivery-claim', {'id': rid})
        with self.assertRaises(MemberError):
            self.access.change('submit', {'email': 'different@example.test', 'name': 'X'}, 'owner@example.test')
        self.assertEqual(len(self.members.listing()['members']), 1)

    def test_revocation_blocks_a_later_approval_email(self):
        self.submit(); rid = self.request()['id']
        self.access.change('capacity', {'limit': 2})
        self.access.change('decision', {'id': rid, 'decision': 'approve'})
        state = self.members.read()
        for member in state['members'].values():
            if member.get('email') == 'applicant@example.test': member['active'] = False
        f.gc.atomic_write_json(self.members.path, state)
        with self.assertRaises(MemberError) as error:
            self.access.change('delivery-claim', {'id': rid})
        self.assertEqual(error.exception.code, 'access-revoked')

    @unittest.skipIf(f.sys.platform == 'win32', 'real flock required')
    def test_concurrent_approvals_cannot_exceed_capacity(self):
        self.submit('first@example.test'); self.submit('second@example.test')
        self.access.change('capacity', {'limit': 2}); results = []
        def approve(rid):
            try:
                self.access.change('decision', {'id': rid, 'decision': 'approve'}); results.append('ok')
            except MemberError as error: results.append(error.code)
        threads = [threading.Thread(target=approve, args=(row['id'],)) for row in self.access.overview()['requests']]
        for thread in threads: thread.start()
        for thread in threads: thread.join(timeout=5)
        self.assertEqual(sorted(results), ['member-limit', 'ok'])
        self.assertEqual(sum(m['active'] for m in self.members.listing()['members']), 2)

    def test_request_cleanup_is_read_only_when_dry_and_preserves_members_and_preferences(self):
        self.submit(); self.access.change('capacity', {'limit': 2})
        self.access.change('decision', {'id': self.request()['id'], 'decision': 'approve'})
        prefs = self.members.save_preferences(self.uid, {'language': 'zh'})
        state = self.members.read()
        for row in state['requests'].values(): row['created_epoch'] = time.time() - 91 * 86400
        f.gc.atomic_write_json(self.members.path, state)
        before = self.members.path.read_bytes()
        self.assertEqual(self.access.cleanup(dry_run=True), 1)
        self.assertEqual(self.members.path.read_bytes(), before)
        self.assertEqual(self.access.cleanup(), 1)
        self.assertEqual(len(self.members.listing()['members']), 2)
        self.assertEqual(self.members.preferences(self.uid), prefs)


@unittest.skipUnless(private.CRYPTO, 'cryptography is required')
class TestActionProof(f.TmpMixin, unittest.TestCase):
    proof = private.TestPrivateAccounts.proof
    headers = private.TestPrivateAccounts.headers

    def setUp(self):
        super().setUp()
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.pem = self.tmp / 'key.pem'
        self.pem.write_bytes(self.key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
        cfg = self.cfg(notes=False); cfg.update(invite_only=True, email_public_key=self.pem)
        self.app = f.glaud_app.App(cfg)
        self.server = self.app.make_server('127.0.0.1', 0)
        threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': .02}, daemon=True).start()
        self.addCleanup(self.server.server_close); self.addCleanup(self.server.shutdown)
        self.client = f.ApiClient(self.server.server_address[1])
    def action_headers(self, purpose='site-admin', method='GET', action='overview', body=b''):
        import base64
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding
        now = int(time.time())
        claims = {'iss': 'glaud-email', 'aud': 'glaud-api', 'purpose': purpose, 'email': 'owner@example.test',
                  'iat': now, 'exp': now + 60, 'method': method, 'path': '/glaud/api/access/' + action,
                  'digest': hashlib.sha256(body).hexdigest()}
        payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).rstrip(b'=')
        signature = self.key.sign(payload, padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32), hashes.SHA256())
        return {'Origin': 'https://kuschonink.com', 'X-Glaud-Request': '1',
                'X-Glaud-Email-Proof': payload.decode() + '.' + base64.urlsafe_b64encode(signature).rstrip(b'=').decode()}

    def test_site_management_requires_separate_scoped_proof(self):
        self.assertEqual(self.client.j('GET', '/glaud/api/access/overview', headers=self.headers())[0], 401)
        self.assertEqual(self.client.j('GET', '/glaud/api/access/overview', headers=self.action_headers())[0], 200)
        self.assertEqual(self.client.j('GET', '/glaud/api/access/overview', headers=self.action_headers(action='member'))[0], 401)
        raw = b'{"limit":4}'
        proof = self.action_headers(method='POST', action='capacity', body=raw)['X-Glaud-Email-Proof']
        self.assertTrue(action_proof(proof, self.pem, 'site-admin', 'POST', '/glaud/api/access/capacity', raw))
        with self.assertRaises(MemberError):
            action_proof(proof, self.pem, 'site-admin', 'POST', '/glaud/api/access/capacity', b'{"limit":50}')
