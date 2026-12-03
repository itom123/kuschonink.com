"""Explicit service membership, email proof verification, and recording-independent preferences."""
from __future__ import annotations

import base64
import contextlib
import fcntl
import json
import os
import re
import secrets
import time
from pathlib import Path

import glaud_common as gc

EMAIL = re.compile(r'^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,63}$')
FORMATS = ('txt', 'md', 'docx')


class MemberError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


def email_address(value):
    value = value.strip().lower() if isinstance(value, str) else ''
    return value if len(value) <= 254 and EMAIL.fullmatch(value) else None


def unb64(value):
    return base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))


def verify_email_proof(proof, public_key_path, purpose='session', now=None):
    """Only the Cloudflare auth object's pinned RSA public key is trusted. No shared private key."""
    if not proof or len(proof) > 4096 or not public_key_path:
        return None
    try:
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import padding
        payload, signature = proof.split('.')
        raw = unb64(payload)
        key = serialization.load_pem_public_key(Path(public_key_path).read_bytes())
        key.verify(unb64(signature), payload.encode('ascii'), padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32), hashes.SHA256())
        data = json.loads(raw)
        clock = time.time() if now is None else now
        if (data.get('iss') != 'glaud-email' or data.get('aud') != 'glaud-api' or data.get('purpose') != purpose
                or type(data.get('iat')) is not int or type(data.get('exp')) is not int
                or data['iat'] > clock + 30 or data['exp'] < clock or data['exp'] - data['iat'] > 120
                or not email_address(data.get('email'))):
            return None
        return data
    except Exception:
        return None


class Members:
    def __init__(self, data, limit=3):
        self.data = Path(data)
        self.path = self.data / 'members.json'
        self.default_limit = limit

    @property
    def limit(self):
        value = self.read().get('limit', self.default_limit)
        return value if type(value) is int and 1 <= value <= 50 else self.default_limit

    @contextlib.contextmanager
    def lock(self):
        self.data.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(self.data / '.members.lock', os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    def read(self):
        value = gc.read_json(self.path, {'schema': 'glaud-members/v1', 'members': {}})
        return value if isinstance(value, dict) and isinstance(value.get('members'), dict) else {'members': {}}

    def by_email(self, email):
        address = email_address(email)
        if not address:
            return None
        return next((dict(member, uid=uid) for uid, member in self.read()['members'].items()
                     if member.get('active') and member.get('email') == address and gc.UID_RE.fullmatch(uid)), None)

    def by_telegram(self, tg_id):
        return next((dict(member, uid=uid) for uid, member in self.read()['members'].items()
                     if member.get('active') and type(tg_id) is int and member.get('telegram_id') == tg_id
                     and gc.UID_RE.fullmatch(uid)), None)

    def get(self, uid):
        member = self.read()['members'].get(uid)
        return dict(member, uid=uid) if isinstance(member, dict) else None

    def preferences(self, uid):
        if not gc.UID_RE.fullmatch(uid):
            raise MemberError(404, 'not-found')
        value = gc.read_json(self.data / 'users' / uid / 'preferences.json', {})
        if not isinstance(value, dict):
            value = {}
        return {'language': value.get('language') if value.get('language') in gc.LANGS else None,
                'export_format': value.get('export_format') if value.get('export_format') in FORMATS else 'txt',
                'speaker_names': [n for n in value.get('speaker_names', []) if isinstance(n, str)][:30]}

    def save_preferences(self, uid, change):
        if not isinstance(change, dict) or any(k not in ('language', 'export_format') for k in change):
            raise MemberError(400, 'bad-preferences')
        if 'language' in change and change['language'] not in gc.LANGS:
            raise MemberError(400, 'bad-language')
        if 'export_format' in change and change['export_format'] not in FORMATS:
            raise MemberError(400, 'bad-format')
        with self.lock():
            value = self.preferences(uid)
            value.update(change)
            gc.atomic_write_json(self.data / 'users' / uid / 'preferences.json', value)
        return value

    def remember_speakers(self, uid, names):
        clean = [n.strip() for n in names if isinstance(n, str) and 0 < len(n.strip()) <= 40
                 and not any(ord(c) < 32 for c in n)]
        with self.lock():
            value = self.preferences(uid)
            value['speaker_names'] = list(dict.fromkeys(clean + value['speaker_names']))[:30]
            gc.atomic_write_json(self.data / 'users' / uid / 'preferences.json', value)

    def listing(self):
        return {'limit': self.limit, 'members': [
            {'uid': uid, 'email': member.get('email'), 'name': member.get('name', ''),
             'active': bool(member.get('active')), 'admin': bool(member.get('admin')),
             'telegram_linked': bool(member.get('telegram_id'))}
            for uid, member in self.read()['members'].items()]}

    def save_member(self, actor, body):
        if not actor or not actor.get('active') or not actor.get('admin'):
            raise MemberError(403, 'admin-required')
        address = email_address(body.get('email')) if body.get('email') else None
        if body.get('email') and not address:
            raise MemberError(400, 'bad-email')
        name = body.get('name', '')
        if not isinstance(name, str) or len(name) > 60 or any(ord(c) < 32 for c in name):
            raise MemberError(400, 'bad-name')
        with self.lock():
            state = self.read()
            uid = body.get('uid')
            existing = state['members'].get(uid) if isinstance(uid, str) else None
            if uid and not existing:
                raise MemberError(404, 'not-found')
            if not uid:
                if not address:
                    raise MemberError(400, 'bad-email')
                uid = secrets.token_hex(8)
                existing = {'created_at': gc.now_iso(), 'admin': False}
            member = dict(existing)
            # An established email is an identity: never hand its recordings to
            # a different person by changing this address. Invite a new member.
            if member.get('email') and address and member['email'] != address:
                raise MemberError(409, 'email-immutable')
            if address and any(m.get('email') == address and key != uid for key, m in state['members'].items()):
                raise MemberError(409, 'already-invited')
            active = body.get('active', True)
            if type(active) is not bool:
                raise MemberError(400, 'bad-request')
            if uid == actor['uid'] and not active:
                raise MemberError(409, 'cannot-revoke-self')
            member.update({'email': address or member.get('email'), 'name': name.strip() or member.get('name', ''), 'active': active})
            updated = dict(state['members'], **{uid: member})
            if sum(bool(m.get('active')) for m in updated.values()) > self.limit:
                raise MemberError(409, 'member-limit')
            if len(updated) > 128:
                raise MemberError(409, 'member-history-full')
            state['members'] = updated
            gc.atomic_write_json(self.path, state)
        return self.listing()
