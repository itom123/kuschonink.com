#!/usr/bin/env python3
"""One-time private membership bootstrap. Read JSON from stdin; print counts only."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'app'))
import glaud_common as gc
from glaud_members import Members, email_address


def main():
    cfg = gc.load_config()
    values = json.load(sys.stdin)
    owner = values.get('owner_telegram_id')
    email = email_address(values.get('owner_email'))
    users = set(values.get('telegram_users', []))
    if type(owner) is not int or owner <= 0 or not email or any(type(user) is not int or user <= 0 for user in users):
        raise SystemExit('invalid membership bootstrap')
    users.add(owner)
    if not 1 <= len(users) <= cfg['member_limit']:
        raise SystemExit('member limit exceeded')
    members = Members(cfg['data'], cfg['member_limit'])
    with members.lock():
        if members.path.exists():
            raise SystemExit('members already configured; use the authenticated Members screen')
        state = {'schema': 'glaud-members/v1', 'created_at': gc.now_iso(), 'members': {}}
        for number, user in enumerate(sorted(users), 1):
            uid = gc.uid_for(user)
            state['members'][uid] = {'email': email if user == owner else None, 'telegram_id': user,
                'name': 'Owner' if user == owner else f'Existing Telegram member {number}',
                'admin': user == owner, 'active': True, 'created_at': gc.now_iso()}
        gc.atomic_write_json(members.path, state)
    languages = gc.read_json(cfg['data'] / 'bot-state.json', {}).get('lang', {})
    for uid in state['members']:
        if languages.get(uid) in gc.LANGS and not (cfg['data'] / 'users' / uid / 'preferences.json').exists():
            members.save_preferences(uid, {'language': languages[uid]})
    print(json.dumps({'configured_members': len(users), 'limit': cfg['member_limit'], 'owner_email_configured': True}))


if __name__ == '__main__':
    main()
