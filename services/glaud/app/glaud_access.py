"""Verified access requests and site-owner decisions, in the atomic membership registry."""
import hashlib
import re
import secrets
import time

import glaud_common as gc
from glaud_members import MemberError, email_address, verify_email_proof


def action_proof(proof, key, purpose, method, path, raw):
    claims = verify_email_proof(proof, key, purpose)
    if not claims or claims.get('method') != method or claims.get('path') != path:
        raise MemberError(401, 'unauthorized')
    if claims.get('digest') != hashlib.sha256(raw).hexdigest():
        raise MemberError(401, 'unauthorized')
    return claims


class Access:
    def __init__(self, members):
        self.members = members

    def overview(self):
        state = self.members.read()
        fields = ('id', 'email', 'name', 'reason', 'status', 'created_at', 'decided_at', 'notification', 'notified_at')
        return {**self.members.listing(), 'requests': [{k: r[k] for k in fields if k in r}
                for r in state.get('requests', {}).values()]}

    def change(self, action, body, email=None):
        with self.members.lock():
            state = self.members.read()
            requests = state.setdefault('requests', {})
            members = state['members']
            if action == 'submit':
                address = email_address(email)
                if not address or address != email_address(body.get('email')):
                    raise MemberError(400, 'bad-email')
                name, reason = body.get('name', ''), body.get('reason', '')
                if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 60 or not isinstance(reason, str)
                        or len(reason) > 600 or any(ord(c) < 32 and c not in '\n\t' for c in name + reason)):
                    raise MemberError(400, 'bad-request')
                existing = next((r for r in requests.values() if r['email'] == address), None)
                member = next((m for m in members.values() if m.get('email') == address and m.get('active')), None)
                if member:
                    return {'status': 'approved'}
                if existing and existing['status'] in ('pending', 'rejected'):
                    return {'status': existing['status']}
                if len(requests) >= 1000:
                    raise MemberError(429, 'request-limit')
                row = {'id': secrets.token_hex(16), 'email': address, 'name': name.strip(), 'reason': reason.strip(),
                       'status': 'pending', 'created_at': gc.now_iso(), 'created_epoch': time.time(), 'notification': 'none'}
                requests[row['id']] = row
                result = {'status': 'pending'}
            elif action == 'capacity':
                limit = body.get('limit')
                if type(limit) is not int or not 1 <= limit <= 50:
                    raise MemberError(400, 'bad-limit')
                if sum(bool(m.get('active')) for m in members.values()) > limit:
                    raise MemberError(409, 'member-limit')
                state['limit'] = limit
                result = {'limit': limit}
            else:
                rid = body.get('id')
                row = requests.get(rid) if isinstance(rid, str) else None
                if not row:
                    raise MemberError(404, 'not-found')
                if action == 'decision':
                    decision = body.get('decision')
                    if decision not in ('approve', 'reject'):
                        raise MemberError(400, 'bad-decision')
                    if decision == 'reject':
                        if row['status'] == 'approved':
                            raise MemberError(409, 'already-approved')
                        row.update(status='rejected', decided_at=gc.now_iso())
                    elif row['status'] != 'approved':
                        found = next(((uid, m) for uid, m in members.items() if m.get('email') == row['email']), None)
                        active = sum(bool(m.get('active')) for m in members.values())
                        if not (found and found[1].get('active')) and active >= self.members.limit:
                            raise MemberError(409, 'member-limit')
                        if not found and len(members) >= 128:
                            raise MemberError(409, 'member-history-full')
                        uid, member = found or (secrets.token_hex(8), {'email': row['email'], 'admin': False, 'name': row['name'], 'created_at': gc.now_iso()})
                        member['active'] = True
                        members[uid] = member
                        row.update(status='approved', decided_at=gc.now_iso(), notification='pending')
                    result = {'status': row['status'], 'notification': row['notification']}
                elif action == 'delivery-claim':
                    if row['status'] != 'approved':
                        raise MemberError(409, 'not-approved')
                    if not any(m.get('active') and m.get('email') == row['email'] for m in members.values()):
                        raise MemberError(409, 'access-revoked')
                    if row.get('notification') == 'sent' or row.get('delivery_until', 0) > time.time():
                        return {'send': False, 'notification': row.get('notification')}
                    # Unknown provider outcomes are never retried automatically.
                    # A deliberate owner retry after the lease may deliver again.
                    claim = secrets.token_hex(16)
                    row.update(delivery_claim=claim, delivery_until=time.time() + 120, notification='sending')
                    result = {'send': True, 'email': row['email'], 'claim': claim}
                elif action == 'delivery-result':
                    if not re.fullmatch('[a-f0-9]{32}', str(body.get('claim', ''))) or body['claim'] != row.get('delivery_claim'):
                        raise MemberError(409, 'delivery-conflict')
                    row.update(notification='sent' if body.get('ok') is True else 'failed', delivery_until=0)
                    row.pop('delivery_claim', None)
                    if body.get('ok') is True:
                        row['notified_at'] = gc.now_iso()
                    result = {'notification': row['notification']}
                else:
                    raise MemberError(404, 'not-found')
            audit = state.setdefault('access_audit', [])
            audit.append({'at': gc.now_iso(), 'action': action, 'request': body.get('id'), 'limit': body.get('limit')})
            state['access_audit'] = audit[-1000:]
            gc.atomic_write_json(self.members.path, state)
            return result

    def cleanup(self, dry_run=False, now=None):
        clock = time.time() if now is None else now
        if dry_run:
            return sum(type(r.get('created_epoch')) in (int, float) and r['created_epoch'] + 90 * 86400 < clock
                       and r.get('delivery_until', 0) < clock for r in self.members.read().get('requests', {}).values())
        if not self.members.path.exists():
            return 0
        with self.members.lock():
            state = self.members.read()
            requests = state.get('requests', {})
            stale = [key for key, row in requests.items() if type(row.get('created_epoch')) in (int, float)
                     and row['created_epoch'] + 90 * 86400 < clock and row.get('delivery_until', 0) < clock]
            if stale and not dry_run:
                for key in stale:
                    del requests[key]
                gc.atomic_write_json(self.members.path, state)
            return len(stale)
