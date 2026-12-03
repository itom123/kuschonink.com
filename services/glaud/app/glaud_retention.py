"""Bounded service storage and scheduled cleanup. Account preferences live outside job folders."""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import json
import os
import re
import secrets
import shutil
import time
from datetime import datetime, timezone
from pathlib import Path

import glaud_common as gc


class StorageError(Exception):
    def __init__(self, code):
        self.status, self.code = 429 if code == 'recording-limit' else 507, code


def inside(path, root):
    absolute, base = Path(path).resolve(), Path(root).resolve()
    if absolute == base or not absolute.is_relative_to(base):
        raise ValueError('unsafe-cleanup-path')
    return absolute


def tree_bytes(path):
    if not Path(path).is_dir() or Path(path).is_symlink():
        return 0
    total = 0
    for directory, folders, files in os.walk(path, followlinks=False):
        folders[:] = [name for name in folders if not (Path(directory) / name).is_symlink()]
        for name in files:
            file = Path(directory) / name
            try:
                if not file.is_symlink():
                    total += file.stat().st_size
            except FileNotFoundError:
                pass
    return total


def storage_usage(data):
    data = Path(data)
    users, reserved, jobs = {}, {}, {}
    for directory in (data / 'users').glob('*'):
        if not gc.UID_RE.fullmatch(directory.name) or directory.is_symlink():
            continue
        users[directory.name] = tree_bytes(directory)
        jobs[directory.name] = len(list((directory / 'jobs').glob('*/meta.json')))
    for file in (data / 'web-uploads').glob('*/*/meta.json'):
        uid = file.parent.parent.name
        if not gc.UID_RE.fullmatch(uid) or not re.fullmatch('[a-f0-9]{32}', file.parent.name) or file.is_symlink():
            continue
        try:
            meta = gc.read_json(file, {})
            if (file.parent / 'source.part').exists() and not meta.get('completed'):
                reserved[uid] = reserved.get(uid, 0) + max(int(meta.get('size') or 0), tree_bytes(file.parent))
        except (OSError, ValueError, TypeError):
            reserved[uid] = reserved.get(uid, 0) + tree_bytes(file.parent)
    return {'users': users, 'reserved': reserved, 'jobs': jobs,
            'total': sum(users.values()) + sum(reserved.values())}


def check_storage(cfg, uid, incoming):
    usage = storage_usage(cfg['data'])
    own = usage['users'].get(uid, 0) + usage['reserved'].get(uid, 0)
    if usage['jobs'].get(uid, 0) >= cfg.get('max_saved_jobs', 200):
        raise StorageError('recording-limit')
    if own + incoming > cfg.get('user_storage_bytes', 4 * 1024**3):
        raise StorageError('account-storage-full')
    if usage['total'] + incoming > cfg.get('total_storage_bytes', 16 * 1024**3):
        raise StorageError('storage-full')
    if shutil.disk_usage(cfg['data']).free < sum(usage['reserved'].values()) + incoming + 1024**3:
        raise StorageError('storage-full')


def epoch(value):
    try:
        return datetime.strptime(value, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc).timestamp()
    except (ValueError, TypeError):
        return None


def expiry(meta, days):
    finished = epoch(meta.get('finished_at'))
    return datetime.fromtimestamp(finished + days * 86400, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ') if finished else None


@contextlib.contextmanager
def available_lock(directory, dry_run=False):
    path = directory / '.lock'
    if path.is_symlink():
        yield False
        return
    if dry_run and not path.exists():
        yield True
        return
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    except OSError:
        yield False
        return
    locked = False
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
        except BlockingIOError:
            pass
        yield locked
    finally:
        if locked:
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def cleanup(cfg, dry_run=False, now=None):
    clock = time.time() if now is None else now
    data = Path(cfg['data']).resolve()
    if cfg.get('retention_days', 7) < 1 or cfg.get('result_retention_days', 30) < cfg.get('retention_days', 7):
        raise ValueError('invalid-retention-policy')
    report = {'dry_run': dry_run, 'source_files': 0, 'jobs': 0, 'uploads': 0,
              'work_dirs': 0, 'skipped_active': 0, 'skipped_unsafe': 0, 'skipped_unknown': 0, 'bytes': 0}
    for user in (data / 'users').glob('*'):
        if user.is_symlink() or not gc.UID_RE.fullmatch(user.name):
            continue
        for job in (user / 'jobs').glob('*'):
            if job.is_symlink() or not gc.JOB_ID_RE.fullmatch(job.name):
                continue
            inside(job, data)
            trash = None
            with available_lock(job, dry_run) as acquired:
                if not acquired:
                    report['skipped_active'] += 1
                    continue
                try:
                    meta = gc.read_meta(job) or {}
                except (OSError, ValueError):
                    report['skipped_unknown'] += 1
                    continue
                if meta.get('status') not in ('done', 'failed') or meta.get('analyzing_notes') or gc.queued_for(data, job.name):
                    report['skipped_active'] += 1
                    continue
                finished = epoch(meta.get('finished_at'))
                if finished is None:
                    report['skipped_unknown'] += 1
                    continue  # unknown timestamps are never guessed into a deletion deadline
                if clock >= finished + cfg.get('result_retention_days', 30) * 86400:
                    report['jobs'] += 1; report['bytes'] += tree_bytes(job)
                    if not dry_run:
                        trash_root = data / '.retention-trash'
                        if trash_root.is_symlink():
                            raise ValueError('unsafe-trash-path')
                        trash_root.mkdir(mode=0o700, exist_ok=True)
                        trash = trash_root / (user.name + '-' + job.name + '-' + secrets.token_hex(3))
                        inside(trash, data)
                        os.rename(job, trash)
                elif clock >= finished + cfg.get('retention_days', 7) * 86400:
                    source = job / 'source'
                    if source.is_symlink():
                        report['skipped_unsafe'] += 1
                    elif source.is_dir():
                        for file in source.iterdir():
                            if file.is_symlink() or not file.is_file():
                                report['skipped_unsafe'] += 1; continue
                            inside(file, data)
                            report['source_files'] += 1; report['bytes'] += file.stat().st_size
                            if not dry_run:
                                file.unlink()
                work = job / 'work'
                if not trash and clock - finished > 86400 and work.is_dir() and not work.is_symlink():
                    inside(work, data)
                    report['work_dirs'] += 1; report['bytes'] += tree_bytes(work)
                    if not dry_run:
                        shutil.rmtree(work)
            if trash is not None:
                inside(trash, data)
                shutil.rmtree(trash)
    for file in (data / 'web-uploads').glob('*/*/meta.json'):
        directory = file.parent
        if (directory.is_symlink() or directory.parent.is_symlink() or not gc.UID_RE.fullmatch(directory.parent.name)
                or not re.fullmatch('[a-f0-9]{32}', directory.name) or file.is_symlink()):
            continue
        inside(directory, data)
        with available_lock(directory, dry_run) as acquired:
            if not acquired:
                report['skipped_active'] += 1; continue
            try:
                meta = gc.read_json(file, {})
                expired = float(meta.get('expires', clock + 1)) < clock
            except (OSError, ValueError, TypeError):
                expired = False
            if expired:
                report['uploads'] += 1; report['bytes'] += tree_bytes(directory)
                if not dry_run:
                    # The lock fd is held until this block exits; Linux permits
                    # unlinking it. The deletion stays inside the service data root.
                    shutil.rmtree(directory)
    trash_root = data / '.retention-trash'
    if trash_root.is_dir() and not trash_root.is_symlink():
        for path in trash_root.iterdir():
            if path.is_dir() and not path.is_symlink() and re.fullmatch(r'[a-f0-9]{16}-\d{8}T\d{6}Z-[a-f0-9]{6}-[a-f0-9]{6}', path.name):
                inside(path, data)
                if not dry_run:
                    shutil.rmtree(path)
    from glaud_access import Access
    from glaud_members import Members
    report['access_requests'] = Access(Members(data)).cleanup(dry_run=dry_run, now=clock)
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--dry-run', action='store_true')
    options = parser.parse_args()
    config = gc.load_config()
    result = cleanup(config, dry_run=options.dry_run)
    if not options.dry_run:
        gc.atomic_write_json(config['data'] / 'retention-last.json', {'finished_at': gc.now_iso(), **result})
    print(json.dumps(result))
