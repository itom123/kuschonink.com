#!/usr/bin/env python3
"""Build data/allowlist.json for the Glaud app from the Telegram users each ClawHub cell lets DM its bot.

Read-only on the cells. Sources (all scanned under ~/.openclaw/fleet/cells/*/):
  cfg      openclaw.json -> channels.telegram.allowFrom and channels.telegram.accounts.<id>.allowFrom
           (numeric ids only; "*" and @usernames ignored; skipped when that scope has dmPolicy "disabled"
           or the account is disabled)
  pairing  state/openclaw.sqlite, table channel_pairing_allow_entries (channel_key = 'telegram'):
           the senders approved by `openclaw pairing approve telegram <code>`. Opened read-only.
  legacy   credentials/telegram*allowFrom*.json  (older OpenClaw layout, {"allowFrom": [...]}) if present
  manual   data/manual-allowlist.json  {"users": [...]}  (owner-edited)

Never prints ids: only counts per source. Safety: if any source could not be read, the previous allowlist is
kept (unioned in) so a transient error never locks existing users out.
Python 3.12 stdlib only.
"""
from __future__ import annotations

import glob
import json
import os
import re
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
for cand in (HERE.parent / 'app', Path.home() / 'glaud-app' / 'app'):
    if (cand / 'glaud_common.py').is_file():
        sys.path.insert(0, str(cand))
        break
try:
    import glaud_common as gc
except ImportError:
    print('allowlist-sync: glaud_common.py not found (expected ~/glaud-app/app/glaud_common.py)')
    sys.exit(2)

CELLS = Path(os.environ.get('GLAUD_CELLS_DIR') or Path.home() / '.openclaw' / 'fleet' / 'cells')
NUM = re.compile(r'^(?:(?:telegram|tg):)?(\d{1,15})$', re.I)


def user_id(v) -> int | None:
    """A positive numeric Telegram user id, or None (wildcards, @names, negative chat ids, junk)."""
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v if v > 0 else None
    if isinstance(v, str):
        m = NUM.match(v.strip())
        if m and int(m.group(1)) > 0:
            return int(m.group(1))
    return None


def ids_of(values) -> set[int]:
    return {i for i in (user_id(v) for v in (values if isinstance(values, list) else [])) if i}


def from_config(path: Path) -> set[int]:
    cfg = json.loads(path.read_text(encoding='utf-8'))
    tg = (cfg.get('channels') or {}).get('telegram')
    if not isinstance(tg, dict) or tg.get('enabled') is False:
        return set()
    out: set[int] = set()
    if tg.get('dmPolicy') != 'disabled':
        out |= ids_of(tg.get('allowFrom'))
    for acct in (tg.get('accounts') or {}).values():
        if isinstance(acct, dict) and acct.get('enabled') is not False and acct.get('dmPolicy') != 'disabled':
            out |= ids_of(acct.get('allowFrom'))
    return out


def from_pairing_db(path: Path) -> set[int]:
    con = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)
    try:
        rows = con.execute("select entry from channel_pairing_allow_entries where channel_key = 'telegram'").fetchall()
    finally:
        con.close()
    return ids_of([r[0] for r in rows])


def from_legacy(path: Path) -> set[int]:
    j = json.loads(path.read_text(encoding='utf-8'))
    return ids_of(j.get('allowFrom') if isinstance(j, dict) else j)


def main() -> int:
    cfg = gc.load_config()
    data: Path = cfg['data']
    counts = {'cfg': set(), 'pairing': set(), 'legacy': set(), 'manual': set()}
    errors = 0
    per_cell = []
    cells = sorted(p for p in CELLS.glob('*') if p.is_dir()) if CELLS.is_dir() else []
    if not cells:
        errors += 1
    for cell in cells:
        short = cell.name.split('-')[0]
        got = {'cfg': set(), 'pairing': set(), 'legacy': set()}
        p = cell / 'openclaw.json'
        if p.is_file():
            try:
                got['cfg'] = from_config(p)
            except Exception:
                errors += 1
        db = cell / 'state' / 'openclaw.sqlite'
        if db.is_file():
            try:
                got['pairing'] = from_pairing_db(db)
            except Exception:
                errors += 1
        for lf in glob.glob(str(cell / 'credentials' / 'telegram*allowFrom*.json')):
            try:
                got['legacy'] |= from_legacy(Path(lf))
            except Exception:
                errors += 1
        for k, v in got.items():
            counts[k] |= v
        if any(got.values()):
            per_cell.append(f"{short}:cfg={len(got['cfg'])},pairing={len(got['pairing'])},legacy={len(got['legacy'])}")
    manual = data / 'manual-allowlist.json'
    try:
        j = gc.read_json(manual, default={'users': []})
        counts['manual'] = ids_of(j.get('users') if isinstance(j, dict) else [])
    except Exception:
        errors += 1

    merged = set().union(*counts.values())
    kept_prev = 0
    target = data / 'allowlist.json'
    if errors:  # never shrink on a partial read
        try:
            prev = ids_of((gc.read_json(target, default={}) or {}).get('users'))
        except Exception:
            prev = set()
        kept_prev = len(prev - merged)
        merged |= prev
    gc.atomic_write_json(target, {'users': sorted(merged), 'updated_at': gc.now_iso()})
    print('allowlist-sync: cells=%d cfg=%d pairing=%d legacy=%d manual=%d total=%d errors=%d kept_from_previous=%d' % (
        len(cells), len(counts['cfg']), len(counts['pairing']), len(counts['legacy']), len(counts['manual']),
        len(merged), errors, kept_prev))
    if per_cell:
        print('allowlist-sync: per cell ' + ' '.join(per_cell))
    return 0


if __name__ == '__main__':
    sys.exit(main())
