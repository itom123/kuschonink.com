"""Shared contract for the Glaud app (bot/API process and engine process).

Owned by the orchestrator. Workers import it; do not change function signatures or file formats
without updating SPEC.md. Python 3.12 stdlib only.
"""
from __future__ import annotations

import contextlib
import fcntl
import hashlib
import json
import math
import os
import re
import secrets
import time
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = 'glaud-app-job/v1'
JOB_ID_RE = re.compile(r'^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$')
UID_RE = re.compile(r'^[0-9a-f]{16}$')
STATUSES = ('queued', 'decoding', 'transcribing', 'analyzing', 'done', 'failed')
STYLES = ('auto', 'summary', 'minutes', 'interview', 'class', 'verbatim')
OPS = ('transcribe', 'analyze')
EVENTS = ('done', 'failed', 'notes')
INTAKE_EXTS = frozenset('wav mp3 m4a aac flac ogg oga opus webm mkv mp4 mov 3gp wma amr'.split())
MAX_JSON = 4 * 1024 * 1024


# UI / notification languages: ISO 639-1 codes. 'zh' is the default.
LANGS = ('zh', 'en', 'ja', 'ko', 'fr', 'es', 'de')
LANG_ALIASES = {'jp': 'ja', 'kr': 'ko', 'cn': 'zh'}


def normalize_lang(value) -> str | None:
    """'zh-CN', 'en_GB', 'JP' ... -> one of LANGS, or None when it is not one of the 7 (or not a language tag)."""
    if not isinstance(value, str):
        return None
    v = value.strip().lower().replace('_', '-')
    if not re.fullmatch(r'[a-z]{2,3}(-[a-z0-9]{2,8})*', v):
        return None
    base = v.split('-')[0]
    base = LANG_ALIASES.get(base, base)
    return base if base in LANGS else None


def lang_from_telegram(code) -> str:
    """Telegram language_code -> UI language. Missing or empty -> zh; any other language -> en."""
    if not isinstance(code, str) or not code.strip():
        return 'zh'
    return normalize_lang(code) or 'en'



def load_config(env: dict | None = None) -> dict:
    """Settings from the environment (systemd EnvironmentFile=config.env + secrets.env)."""
    e = os.environ if env is None else env
    home = Path(e.get('HOME', str(Path.home())))
    def path(key, default):
        return Path(os.path.expanduser(e.get(key) or default)).resolve() if (e.get(key) or default) else None
    return {
        'data': path('GLAUD_DATA', str(home / 'glaud-app/data')),
        'botapi_root': (e.get('GLAUD_BOTAPI_ROOT') or 'http://127.0.0.1:18090').rstrip('/'),
        'tgapi_dir': path('GLAUD_TGAPI_DIR', str(home / 'glaud-app/tgapi')),
        'http_host': e.get('GLAUD_HTTP_HOST') or '127.0.0.1',
        'http_port': int(e.get('GLAUD_HTTP_PORT') or 19210),
        'public_url': (e.get('GLAUD_PUBLIC_URL') or '').strip(),
        'llm_base': (e.get('GLAUD_LLM_BASE') or 'https://api.getag.org/v1').rstrip('/'),
        'llm_model': e.get('GLAUD_LLM_MODEL') or 'gpt-5.6-terra',
        'runner_dir': path('GLAUD_RUNNER_DIR', str(home / 'glaud-fleet/runner')),
        'retention_days': int(e.get('GLAUD_SOURCE_RETENTION_DAYS') or 7),
        'result_retention_days': int(e.get('GLAUD_RESULT_RETENTION_DAYS') or 30),
        'invite_only': (e.get('GLAUD_ACCESS_MODE') or '').strip() == 'invite-only',
        'member_limit': int(e.get('GLAUD_MEMBER_LIMIT') or 3),
        'email_public_key': path('GLAUD_EMAIL_PUBLIC_KEY', ''),
        'user_storage_bytes': int(e.get('GLAUD_USER_STORAGE_BYTES') or 4 * 1024**3),
        'total_storage_bytes': int(e.get('GLAUD_TOTAL_STORAGE_BYTES') or 16 * 1024**3),
        'max_saved_jobs': int(e.get('GLAUD_MAX_SAVED_JOBS') or 200),
        'max_bytes': int(e.get('GLAUD_MAX_BYTES') or 2 * 1024 ** 3),
        # Off by default: read SPEC.md "Runner lock" before enabling.
        'hold_runner_lock': (e.get('GLAUD_HOLD_RUNNER_LOCK') or '').strip() == '1',
        # Secrets: present only in the process environment; never log them.
        'bot_token': e.get('GLAUD_BOT_TOKEN') or '',
        'llm_api_key': e.get('GLAUD_LLM_API_KEY') or '',
        # Transcript-only unless notes are switched on explicitly AND there is an LLM key.
        'notes_enabled': (e.get('GLAUD_NOTES') or '').strip().lower() == 'on' and bool(e.get('GLAUD_LLM_API_KEY')),
    }


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def uid_for(tg_user_id: int) -> str:
    """Directory name for a Telegram user; raw ids never appear in paths or logs."""
    return hashlib.sha256(f'glaud-user:{int(tg_user_id)}'.encode()).hexdigest()[:16]


def new_job_id() -> str:
    return datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + secrets.token_hex(3)


def ensure_dirs(data: Path) -> None:
    for sub in ('', 'users', 'queue', 'queue/.work', 'outbox'):
        p = data / sub
        p.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(p, 0o700)


def job_dir(data: Path, uid: str, job_id: str) -> Path:
    if not UID_RE.match(uid or '') or not JOB_ID_RE.match(job_id or ''):
        raise ValueError('bad-id')
    return data / 'users' / uid / 'jobs' / job_id


def user_jobs(data: Path, uid: str) -> list[Path]:
    if not UID_RE.match(uid or ''):
        raise ValueError('bad-id')
    root = data / 'users' / uid / 'jobs'
    if not root.is_dir():
        return []
    return sorted((p for p in root.iterdir() if p.is_dir() and JOB_ID_RE.match(p.name)), key=lambda p: p.name, reverse=True)


def read_json(path: Path, default=None, max_bytes: int = MAX_JSON):
    try:
        with open(path, 'rb') as f:
            raw = f.read(max_bytes + 1)
    except FileNotFoundError:
        return default
    if len(raw) > max_bytes:
        raise ValueError('json-too-large')
    return json.loads(raw.decode('utf-8'))


def atomic_write_json(path: Path, obj) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_name(f'.{path.name}.{os.getpid()}.{secrets.token_hex(3)}.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)
        raise


@contextlib.contextmanager
def job_lock(jdir: Path):
    """Exclusive lock for read-modify-write of meta.json / speakers.json in one job dir."""
    jdir.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(jdir / '.lock', os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def read_meta(jdir: Path) -> dict | None:
    return read_json(jdir / 'meta.json')


def update_meta(jdir: Path, mutate) -> dict:
    """Locked read-modify-write. `mutate(meta)` changes the dict in place (return value ignored)."""
    with job_lock(jdir):
        meta = read_json(jdir / 'meta.json')
        if meta is None:
            raise FileNotFoundError('meta')
        before = meta.get('status')
        mutate(meta)
        if meta.get('status') != before:
            meta['stage_at'] = now_iso()
        atomic_write_json(jdir / 'meta.json', meta)
        return meta


def new_meta(*, job_id: str, uid: str, chat_id: int, lang: str, source: dict, ask: str | None,
             style: str = 'auto', eta: int = 3) -> dict:
    t = now_iso()
    return {
        'schema': SCHEMA, 'job_id': job_id, 'user': uid, 'chat_id': int(chat_id), 'lang': lang if lang in LANGS else 'zh',
        'source': source, 'ask': ask, 'style': style if style in STYLES else 'auto',
        'status': 'queued', 'stage_at': t, 'created_at': t, 'finished_at': None,
        'duration_s': None, 'language': None, 'speakers': None, 'utterances': None,
        'eta_minutes': int(eta), 'error': None, 'warnings': [], 'notes': [], 'analyzing_notes': False,
        'notify': {'received_sent': False, 'done_sent': False},
    }


def safe_name(name: str | None, default: str = 'input') -> str:
    base = os.path.basename((name or '').replace('\\', '/')).strip()
    stem, dot, ext = base.rpartition('.')
    if not dot:
        stem, ext = base, ''
    stem = re.sub(r'[^\w\-. ()　-鿿가-힯]+', '_', stem).strip(' ._')[:100] or default
    ext = re.sub(r'[^A-Za-z0-9]', '', ext)[:8].lower()
    return f'{stem}.{ext}' if ext else stem


def eta_minutes(nbytes: int | None, duration_s: float | None = None) -> int:
    """Rough wall-clock estimate (queue + decode + Whisper turbo + diarization + notes) on uk-02."""
    if duration_s:
        minutes = duration_s / 60
    else:
        minutes = (nbytes or 0) / (1024 * 1024)  # ~1 MB per minute for compressed audio; WAV overestimates
    return max(2, math.ceil(2 + minutes * 0.08))


def _stamp() -> str:
    return f'{time.time_ns():020d}'


def enqueue(data: Path, uid: str, job_id: str, op: str, **params) -> Path:
    if op not in OPS:
        raise ValueError('bad-op')
    job_dir(data, uid, job_id)  # validates ids
    path = data / 'queue' / f'{_stamp()}-{job_id}.{op}.json'
    atomic_write_json(path, {'user': uid, 'job_id': job_id, 'op': op, 'params': params, 'queued_at': now_iso()})
    return path


def claim_next(data: Path):
    """Oldest queued request, atomically moved into queue/.work/. Returns (work_path, payload) or None."""
    q = data / 'queue'
    for p in sorted(q.glob('*.json')):
        target = q / '.work' / p.name
        try:
            os.rename(p, target)
        except FileNotFoundError:
            continue
        try:
            return target, read_json(target)
        except (ValueError, json.JSONDecodeError):
            target.rename(q / '.work' / (p.name + '.bad'))
    return None


def finish_claim(work_path: Path) -> None:
    with contextlib.suppress(FileNotFoundError):
        os.unlink(work_path)


def requeue_stale(data: Path) -> int:
    """Engine startup: move unfinished claims back to the queue (keeps original order)."""
    n = 0
    for p in sorted((data / 'queue' / '.work').glob('*.json')):
        os.rename(p, data / 'queue' / p.name)
        n += 1
    return n


def queued_for(data: Path, job_id: str) -> list[Path]:
    """Queued or in-progress requests for one job (used to refuse delete while working)."""
    q = data / 'queue'
    return [p for p in list(q.glob(f'*-{job_id}.*.json')) + list((q / '.work').glob(f'*-{job_id}.*.json'))]


def emit(data: Path, uid: str, job_id: str, event: str, **params) -> Path:
    if event not in EVENTS:
        raise ValueError('bad-event')
    job_dir(data, uid, job_id)
    path = data / 'outbox' / f'{_stamp()}-{job_id}.{event}.json'
    atomic_write_json(path, {'user': uid, 'job_id': job_id, 'event': event, 'params': params, 'at': now_iso()})
    return path


def list_outbox(data: Path) -> list[Path]:
    return sorted((data / 'outbox').glob('*.json'))
