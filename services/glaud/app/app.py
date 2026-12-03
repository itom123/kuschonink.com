#!/usr/bin/env python3
"""Glaud app: Telegram bot poller + outbox sender + Mini App HTTP API (one process, three threads).

    Python 3.12; email identity proofs use the OS cryptography package. Config comes from the environment, see
glaud_common.load_config. Logs are structured one-liners: event + update id + uid hash only.
Never logs tokens, initData, Telegram ids, file ids or message text.
"""
from __future__ import annotations

import base64
import calendar
import collections
import hashlib
import hmac
import importlib
import json
import os
import re
import secrets
import shutil
import signal
import stat
import sys
import threading
import time
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, parse_qsl, quote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glaud_common as gc  # noqa: E402
from botapi import BotApi, BotApiError  # noqa: E402
from glaud_web import Browser, WebError  # noqa: E402
from glaud_access import Access, action_proof
from glaud_members import Members, MemberError, verify_email_proof  # noqa: E402
from glaud_retention import StorageError, check_storage, storage_usage, expiry  # noqa: E402

TG_API_PREFIX = '/var/lib/telegram-bot-api'
AUTH_MAX_AGE = 24 * 3600
AUTH_FUTURE_SKEW = 300
DL_TTL = 600
MAX_BODY = 64 * 1024
MAX_INITDATA = 8192
DUP_WINDOW = 600
OUTBOX_MAX_AGE = 24 * 3600
SUMMARY_CAP = 3500
MAX_ASK = 2000
MAX_SPEAKER_NAME = 40
EXPORT_FORMATS = {
    'md': ('text/markdown; charset=utf-8', 'md'),
    'docx': ('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'),
    'txt': ('text/plain; charset=utf-8', 'txt'),
}
STATIC_FILES = {
    'index.html': 'text/html; charset=utf-8',
    'app.js': 'text/javascript; charset=utf-8',
    'style.css': 'text/css; charset=utf-8',
    'favicon.svg': 'image/svg+xml',
    'icon.svg': 'image/svg+xml',
}
STATIC_DIR = Path(__file__).resolve().parent / 'static'
DL_TOKEN_RE = re.compile(r'^[A-Za-z0-9_\-]{1,600}\.[A-Za-z0-9_\-]{20,100}$')


# ---------------------------------------------------------------- logging

def _clean(v) -> str:
    return re.sub(r'[^\w.\-:/]', '_', str(v))[:80]


def log(event: str, **kv) -> None:
    parts = [time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), f'event={_clean(event)}']
    parts += [f'{k}={_clean(v)}' for k, v in kv.items() if v is not None]
    try:
        print(' '.join(parts), file=sys.stderr, flush=True)
    except Exception:  # noqa: BLE001  logging must never break the app
        pass


def iso_to_epoch(s) -> float | None:
    try:
        return float(calendar.timegm(time.strptime(s, '%Y-%m-%dT%H:%M:%SZ')))
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------- auth

def verify_init_data(init_data: str, bot_token: str, now: float | None = None, max_age: int = AUTH_MAX_AGE) -> dict | None:
    """Telegram Mini App initData check. Returns the `user` dict, or None if invalid/expired."""
    if not init_data or not bot_token or len(init_data) > MAX_INITDATA:
        return None
    try:
        pairs = parse_qsl(init_data, keep_blank_values=True, max_num_fields=50)
    except ValueError:
        return None
    fields: dict[str, str] = {}
    for k, v in pairs:
        if k in fields:
            return None
        fields[k] = v
    got = fields.pop('hash', None)
    if not got:
        return None
    dcs = '\n'.join(f'{k}={fields[k]}' for k in sorted(fields))
    secret = hmac.new(b'WebAppData', bot_token.encode(), hashlib.sha256).digest()
    calc = hmac.new(secret, dcs.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(calc.encode(), got.lower().encode('utf-8', 'replace')):
        return None
    try:
        auth_date = int(fields.get('auth_date', ''))
    except ValueError:
        return None
    t = time.time() if now is None else now
    if t - auth_date > max_age or auth_date - t > AUTH_FUTURE_SKEW:
        return None
    try:
        user = json.loads(fields.get('user', ''))
    except ValueError:
        return None
    if not isinstance(user, dict) or not isinstance(user.get('id'), int) or isinstance(user.get('id'), bool):
        return None
    return user


def _b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()


def _unb64u(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


def _dl_key(bot_token: str) -> bytes:
    return hashlib.sha256(('glaud-dl:' + bot_token).encode()).digest()


def make_dl_token(bot_token: str, uid: str, job_id: str, fmt: str, exp: int) -> str:
    payload = json.dumps({'u': uid, 'j': job_id, 'f': fmt, 'e': int(exp)}, separators=(',', ':')).encode()
    sig = hmac.new(_dl_key(bot_token), payload, hashlib.sha256).digest()
    return _b64u(payload) + '.' + _b64u(sig)


def verify_dl_token(bot_token: str, token: str, now: float | None = None) -> tuple[str, dict | None]:
    """Returns ('ok', payload) | ('expired', None) | ('invalid', None). Signature is checked first."""
    if not bot_token or not isinstance(token, str) or not DL_TOKEN_RE.match(token):
        return 'invalid', None
    p64, _, s64 = token.partition('.')
    try:
        payload, sig = _unb64u(p64), _unb64u(s64)
    except (ValueError, TypeError):
        return 'invalid', None
    calc = hmac.new(_dl_key(bot_token), payload, hashlib.sha256).digest()
    if not hmac.compare_digest(calc, sig):
        return 'invalid', None
    try:
        obj = json.loads(payload.decode('utf-8'))
        uid, job_id, fmt, exp = obj['u'], obj['j'], obj['f'], obj['e']
    except (ValueError, KeyError, TypeError):
        return 'invalid', None
    if (not isinstance(uid, str) or not gc.UID_RE.match(uid) or not isinstance(job_id, str) or not gc.JOB_ID_RE.match(job_id)
            or fmt not in EXPORT_FORMATS or not isinstance(exp, int) or isinstance(exp, bool)):
        return 'invalid', None
    if (time.time() if now is None else now) > exp:
        return 'expired', None
    return 'ok', obj


# ---------------------------------------------------------------- path mapping, captions

def map_tgapi_path(file_path, tgapi_dir) -> Path | None:
    """Map a Bot API `file_path` (absolute under /var/lib/telegram-bot-api) to the host tgapi dir.
    Returns None for anything that resolves outside it (traversal, symlinks, prefix tricks)."""
    if not isinstance(file_path, str) or not file_path or '\x00' in file_path:
        return None
    if file_path.startswith('/'):
        if not file_path.startswith(TG_API_PREFIX + '/'):
            return None
        rel = file_path[len(TG_API_PREFIX) + 1:]
    else:
        rel = file_path
    rel = rel.lstrip('/')
    if not rel:
        return None
    base = os.path.realpath(str(tgapi_dir))
    cand = os.path.realpath(os.path.join(base, rel))
    try:
        if os.path.commonpath([base, cand]) != base or cand == base:
            return None
    except ValueError:
        return None
    return Path(cand)


_STYLE_RULES = (
    ('minutes', re.compile(r'纪要|紀要|会议记录|會議記錄|\bminutes\b|\bmeeting notes\b', re.I)),
    ('interview', re.compile(r'采访|訪談|访谈|\binterview', re.I)),
    ('class', re.compile(r'课|課|讲座|\bclass\b|\bclasses\b|\blecture|\blesson', re.I)),
    ('verbatim', re.compile(r'逐字|\bverbatim\b|\bjust the transcript\b|\btranscript only\b', re.I)),
    ('summary', re.compile(r'总结|總結|摘要|\bsummary\b|\bsummari[sz]e\b|\btl;?dr\b', re.I)),
)


def style_from_caption(caption: str | None) -> str:
    if not caption:
        return 'auto'
    for style, rx in _STYLE_RULES:
        if rx.search(caption):
            return style
    return 'auto'


# ---------------------------------------------------------------- texts

STATUS_LABEL = {
    'zh': {'queued': '排队中', 'decoding': '解码中', 'transcribing': '转写中', 'analyzing': '整理中', 'done': '已完成', 'failed': '失败'},
    'en': {'queued': 'queued', 'decoding': 'decoding', 'transcribing': 'transcribing', 'analyzing': 'analysing', 'done': 'done', 'failed': 'failed'},
    'ja': {'queued': '待機中', 'decoding': 'デコード中', 'transcribing': '文字起こし中', 'analyzing': '整理中', 'done': '完了', 'failed': '失敗'},
    'ko': {'queued': '대기 중', 'decoding': '디코딩 중', 'transcribing': '전사 중', 'analyzing': '정리 중', 'done': '완료', 'failed': '실패'},
    'fr': {'queued': 'en attente', 'decoding': 'décodage', 'transcribing': 'transcription', 'analyzing': 'analyse', 'done': 'terminé', 'failed': 'échec'},
    'es': {'queued': 'en cola', 'decoding': 'decodificando', 'transcribing': 'transcribiendo', 'analyzing': 'analizando', 'done': 'listo', 'failed': 'error'},
    'de': {'queued': 'wartet', 'decoding': 'Dekodierung', 'transcribing': 'Transkription', 'analyzing': 'Analyse', 'done': 'fertig', 'failed': 'fehlgeschlagen'},
}
ERROR_TEXT = {
    'zh': {
        'unsupported-format': '文件格式暂不支持，请换成常见的音频或视频格式（mp3、m4a、wav、mp4 等）。',
        'decode-failed': '文件无法解码，可能已损坏。请重新导出后再发一次。',
        'too-long': '录音太长，超过了单次处理上限（约 4 小时）。请分段后再发。',
        'asr-failed': '转写失败了，稍后请重试。',
        'diarization-failed': '说话人区分失败了，稍后请重试。',
        'gpu-busy': '服务器一直在忙，这次没能排上处理。请稍后重新发送这个文件。',
        'timeout': '处理超时了。请稍后重新发送，或把录音分段后再发。',
        'no-speech': '这段录音里没有识别到语音。',
        'internal': '处理时出了内部错误，稍后请重试。',
    },
    'en': {
        'unsupported-format': 'This file format is not supported. Please send a common audio or video format (mp3, m4a, wav, mp4, ...).',
        'decode-failed': 'The file could not be decoded, it may be damaged. Please re-export it and send it again.',
        'too-long': 'The recording is longer than the per-job limit (about 4 hours). Please split it and resend.',
        'asr-failed': 'Transcription failed. Please try again later.',
        'diarization-failed': 'Speaker separation failed. Please try again later.',
        'gpu-busy': 'The server stayed busy and could not get to this file. Please send it again later.',
        'timeout': 'Processing timed out. Please send it again later, or split the recording.',
        'no-speech': 'No speech was detected in this recording.',
        'internal': 'An internal error occurred while processing. Please try again later.',
    },
    'ja': {
        'unsupported-format': 'このファイル形式には対応していません。一般的な音声または動画形式（mp3、m4a、wav、mp4 など）で送ってください。',
        'decode-failed': 'ファイルをデコードできませんでした。破損している可能性があります。書き出し直してからもう一度送ってください。',
        'too-long': '録音が1回あたりの上限（約4時間）を超えています。分割してから送り直してください。',
        'asr-failed': '文字起こしに失敗しました。しばらくしてからもう一度お試しください。',
        'diarization-failed': '話者の区別に失敗しました。しばらくしてからもう一度お試しください。',
        'gpu-busy': 'サーバーが混み合っていて、今回は処理できませんでした。しばらくしてからこのファイルをもう一度送ってください。',
        'timeout': '処理がタイムアウトしました。しばらくしてから送り直すか、録音を分割してください。',
        'no-speech': 'この録音から音声は検出されませんでした。',
        'internal': '処理中に内部エラーが発生しました。しばらくしてからもう一度お試しください。',
    },
    'ko': {
        'unsupported-format': '지원하지 않는 파일 형식이에요. 일반적인 오디오나 동영상 형식(mp3, m4a, wav, mp4 등)으로 보내 주세요.',
        'decode-failed': '파일을 디코딩할 수 없어요. 손상되었을 수 있으니 다시 내보낸 뒤 보내 주세요.',
        'too-long': '녹음이 한 번에 처리할 수 있는 길이(약 4시간)를 넘어요. 나누어서 다시 보내 주세요.',
        'asr-failed': '전사에 실패했어요. 잠시 후 다시 시도해 주세요.',
        'diarization-failed': '화자 구분에 실패했어요. 잠시 후 다시 시도해 주세요.',
        'gpu-busy': '서버가 계속 바빠서 이번에는 처리하지 못했어요. 잠시 후 이 파일을 다시 보내 주세요.',
        'timeout': '처리 시간이 초과됐어요. 잠시 후 다시 보내거나 녹음을 나누어 보내 주세요.',
        'no-speech': '이 녹음에서 음성이 감지되지 않았어요.',
        'internal': '처리 중 내부 오류가 발생했어요. 잠시 후 다시 시도해 주세요.',
    },
    'fr': {
        'unsupported-format': "Ce format de fichier n'est pas pris en charge. Envoyez un format audio ou vidéo courant (mp3, m4a, wav, mp4, ...).",
        'decode-failed': "Le fichier n'a pas pu être décodé ; il est peut-être endommagé. Exportez-le à nouveau et renvoyez-le.",
        'too-long': "L'enregistrement dépasse la limite par tâche (environ 4 heures). Découpez-le et renvoyez-le.",
        'asr-failed': 'La transcription a échoué. Réessayez plus tard.',
        'diarization-failed': 'La séparation des intervenants a échoué. Réessayez plus tard.',
        'gpu-busy': "Le serveur est resté occupé et n'a pas pu traiter ce fichier. Renvoyez-le plus tard.",
        'timeout': "Le traitement a expiré. Renvoyez le fichier plus tard, ou découpez l'enregistrement.",
        'no-speech': "Aucune parole n'a été détectée dans cet enregistrement.",
        'internal': "Une erreur interne s'est produite pendant le traitement. Réessayez plus tard.",
    },
    'es': {
        'unsupported-format': 'Este formato de archivo no es compatible. Envía un formato de audio o vídeo habitual (mp3, m4a, wav, mp4, ...).',
        'decode-failed': 'No se pudo decodificar el archivo; puede estar dañado. Vuelve a exportarlo y envíalo de nuevo.',
        'too-long': 'La grabación supera el límite por tarea (unas 4 horas). Divídela y vuelve a enviarla.',
        'asr-failed': 'La transcripción ha fallado. Inténtalo de nuevo más tarde.',
        'diarization-failed': 'La separación de hablantes ha fallado. Inténtalo de nuevo más tarde.',
        'gpu-busy': 'El servidor siguió ocupado y no pudo procesar este archivo. Envíalo de nuevo más tarde.',
        'timeout': 'El procesamiento ha superado el tiempo límite. Envíalo de nuevo más tarde o divide la grabación.',
        'no-speech': 'No se detectó voz en esta grabación.',
        'internal': 'Se produjo un error interno durante el procesamiento. Inténtalo de nuevo más tarde.',
    },
    'de': {
        'unsupported-format': 'Dieses Dateiformat wird nicht unterstützt. Bitte sende ein gängiges Audio- oder Videoformat (mp3, m4a, wav, mp4, ...).',
        'decode-failed': 'Die Datei konnte nicht dekodiert werden, sie ist möglicherweise beschädigt. Bitte exportiere sie neu und sende sie erneut.',
        'too-long': 'Die Aufnahme ist länger als das Limit pro Auftrag (etwa 4 Stunden). Bitte teile sie auf und sende sie erneut.',
        'asr-failed': 'Die Transkription ist fehlgeschlagen. Bitte versuche es später noch einmal.',
        'diarization-failed': 'Die Sprechertrennung ist fehlgeschlagen. Bitte versuche es später noch einmal.',
        'gpu-busy': 'Der Server war dauerhaft ausgelastet und konnte diese Datei nicht bearbeiten. Bitte sende sie später noch einmal.',
        'timeout': 'Die Verarbeitung hat zu lange gedauert. Bitte sende die Datei später erneut oder teile die Aufnahme auf.',
        'no-speech': 'In dieser Aufnahme wurde keine Sprache erkannt.',
        'internal': 'Bei der Verarbeitung ist ein interner Fehler aufgetreten. Bitte versuche es später noch einmal.',
    },
}
TEXT = {
    'zh': {
        'welcome': '你好，我是 Glaud。\n把录音、语音、视频或会议文件直接发给我（最大 2 GB），我会转写、区分说话人并整理笔记。\n发送时可以加一句说明，例如“整理成会议纪要”或“客户反对了什么？”。\n\n命令：/jobs 最近任务，/lang zh|en|ja|ko|fr|es|de 切换语言，/help 帮助。',
        'help': '发送或转发录音、语音、视频、会议文件即可。附上的文字会作为你的要求（含“纪要”“课”“采访”等词会选对应笔记风格）。\n/jobs 查看最近 10 个任务\n/lang zh|en|ja|ko|fr|es|de 切换语言',
        'open_btn': '在 Glaud 中打开',
        'received': '已收到「{name}」（{size}）。预计约 {eta} 分钟，完成后我会通知你。',
        'duplicate': '这个文件刚刚已经提交过了（「{name}」，状态：{status}），不会重复处理。',
        'unsupported': '这个文件类型我暂时处理不了。请发送音频、语音或视频文件。',
        'too_large': '文件太大了（上限 {limit}）。',
        'dl_failed': '没能取到这个文件，请稍后再发一次。',
        'text_hint': '请直接发送录音、语音或视频文件给我。需要帮助请发 /help。',
        'refusal': '抱歉，Glaud 目前只对受邀用户开放，暂时无法处理你的文件。',
        'jobs_head': '最近的任务：',
        'jobs_none': '还没有任务。把录音发给我就会开始。',
        'lang_set': '已切换为中文。',
        'lang_usage': '用法：/lang zh|en|ja|ko|fr|es|de',
        'done_head': '「{name}」已处理完成。',
        'done_nonotes': '转写稿见附件。',
        'warn_analysis': '提示：笔记暂时无法生成，先提供转写稿。',
        'warn_no_speech': '这段录音里没有识别到语音，所以没有转写稿。',
        'notes_head': '「{name}」的新笔记已生成。',
        'failed_head': '「{name}」处理失败。',
        'transcript_caption': '转写稿',
        'welcome_t': '你好，我是 Glaud 转写。\n把录音、语音、视频或会议文件直接发给我（最大 2 GB），我会转写成文字并区分说话人，完成后把转写稿发给你。\n\n命令：/jobs 最近任务，/lang zh|en|ja|ko|fr|es|de 切换语言，/help 帮助。',
        'help_t': '发送或转发录音、语音、视频、会议文件即可，完成后你会收到带说话人的转写稿。\n/jobs 查看最近 10 个任务\n/lang zh|en|ja|ko|fr|es|de 切换语言',
        'done_meta': '时长 {dur} · {n} 位说话人',
        'preview_head': '开头预览：',
    },
    'en': {
        'welcome': 'Hi, I am Glaud.\nSend me a recording, voice message, video or meeting file (up to 2 GB) and I will transcribe it, separate the speakers and write notes.\nAdd a caption with your request, e.g. "turn this into meeting minutes" or "what did the client object to?".\n\nCommands: /jobs recent jobs, /lang zh|en|ja|ko|fr|es|de switch language, /help help.',
        'help': 'Send or forward a recording, voice message, video or meeting file. Your caption is treated as your request (words like "minutes", "class", "interview" pick the matching note style).\n/jobs shows your last 10 jobs\n/lang zh|en|ja|ko|fr|es|de switches language',
        'open_btn': 'Open in Glaud',
        'received': 'Received "{name}" ({size}). Estimated about {eta} min; I will message you when it is done.',
        'duplicate': 'You just sent this same file ("{name}", status: {status}), so I am not processing it twice.',
        'unsupported': 'I cannot process this file type. Please send an audio, voice or video file.',
        'too_large': 'The file is too large (limit {limit}).',
        'dl_failed': 'I could not fetch that file. Please try sending it again later.',
        'text_hint': 'Please send me a recording, voice message or video file. Send /help for help.',
        'refusal': 'Sorry, Glaud is open to invited users only for now, so I cannot process your file.',
        'jobs_head': 'Recent jobs:',
        'jobs_none': 'No jobs yet. Send me a recording to start.',
        'lang_set': 'Language set to English.',
        'lang_usage': 'Usage: /lang zh|en|ja|ko|fr|es|de',
        'done_head': '"{name}" is done.',
        'done_nonotes': 'The transcript is attached.',
        'warn_analysis': 'Note: notes could not be generated right now; here is the transcript.',
        'warn_no_speech': 'No speech was detected in this recording, so there is no transcript.',
        'notes_head': 'New notes for "{name}" are ready.',
        'failed_head': '"{name}" failed.',
        'transcript_caption': 'Transcript',
        'welcome_t': 'Hi, I am Glaud transcription.\nSend me a recording, voice message, video or meeting file (up to 2 GB). I will transcribe it, separate the speakers and send you the transcript.\n\nCommands: /jobs recent jobs, /lang zh|en|ja|ko|fr|es|de switch language, /help help.',
        'help_t': 'Send or forward a recording, voice message, video or meeting file. You get back a transcript with speakers.\n/jobs shows your last 10 jobs\n/lang zh|en|ja|ko|fr|es|de switches language',
        'done_meta': 'Duration {dur} · speakers: {n}',
        'preview_head': 'Preview:',
    },
    'ja': {
        'welcome': 'こんにちは、Glaudです。\n録音、音声メッセージ、動画、会議ファイル（最大2 GB）をそのまま送ってください。文字起こしと話者の区別を行い、ノートにまとめます。\n送信時に一言添えることもできます。例：「議事録にまとめて」「お客様は何に反対していましたか？」\n\nコマンド：/jobs 最近のジョブ、/lang zh|en|ja|ko|fr|es|de 言語の切り替え、/help ヘルプ。',
        'help': '録音、音声メッセージ、動画、会議ファイルを送信または転送してください。添えた文章はご要望として扱います（「議事録」「授業」「インタビュー」などの語があると、対応するノート形式を選びます）。\n/jobs 直近10件のジョブを表示\n/lang zh|en|ja|ko|fr|es|de 言語を切り替え',
        'open_btn': 'Glaudで開く',
        'received': '「{name}」（{size}）を受け取りました。完了まで約{eta}分の見込みです。終わりましたらお知らせします。',
        'duplicate': 'このファイルはたった今送信済みです（「{name}」、状態：{status}）。二重には処理しません。',
        'unsupported': 'このファイル形式は処理できません。音声、音声メッセージ、または動画ファイルを送ってください。',
        'too_large': 'ファイルが大きすぎます（上限 {limit}）。',
        'dl_failed': 'ファイルを取得できませんでした。しばらくしてからもう一度送ってください。',
        'text_hint': '録音、音声メッセージ、動画ファイルを送ってください。ヘルプは /help です。',
        'refusal': '申し訳ありません。Glaudは現在、招待されたユーザーのみご利用いただけるため、ファイルを処理できません。',
        'jobs_head': '最近のジョブ：',
        'jobs_none': 'ジョブはまだありません。録音を送ると始まります。',
        'lang_set': '言語を日本語に切り替えました。',
        'lang_usage': '使い方：/lang zh|en|ja|ko|fr|es|de',
        'done_head': '「{name}」の処理が完了しました。',
        'done_nonotes': '文字起こしを添付しました。',
        'warn_analysis': '注意：現在ノートを作成できないため、文字起こしのみお送りします。',
        'warn_no_speech': 'この録音からは音声が検出されなかったため、文字起こしはありません。',
        'notes_head': '「{name}」の新しいノートができました。',
        'failed_head': '「{name}」の処理に失敗しました。',
        'transcript_caption': '文字起こし',
        'welcome_t': 'こんにちは、Glaud文字起こしです。\n録音、音声メッセージ、動画、会議ファイル（最大2 GB）をそのまま送ってください。文字起こしと話者の区別を行い、完了したら文字起こしをお送りします。\n\nコマンド：/jobs 最近のジョブ、/lang zh|en|ja|ko|fr|es|de 言語の切り替え、/help ヘルプ。',
        'help_t': '録音、音声メッセージ、動画、会議ファイルを送信または転送してください。完了すると、話者付きの文字起こしが届きます。\n/jobs 直近10件のジョブを表示\n/lang zh|en|ja|ko|fr|es|de 言語を切り替え',
        'done_meta': '長さ {dur} · 話者 {n} 人',
        'preview_head': '冒頭プレビュー：',
    },
    'ko': {
        'welcome': '안녕하세요, Glaud입니다.\n녹음, 음성 메시지, 동영상, 회의 파일(최대 2 GB)을 그대로 보내 주세요. 받아 적고, 화자를 구분하고, 노트로 정리해 드려요.\n보낼 때 요청을 한 줄 덧붙일 수도 있어요. 예: "회의록으로 정리해 줘", "고객이 무엇에 반대했나요?"\n\n명령어: /jobs 최근 작업, /lang zh|en|ja|ko|fr|es|de 언어 변경, /help 도움말.',
        'help': '녹음, 음성 메시지, 동영상, 회의 파일을 보내거나 전달해 주세요. 함께 적은 글은 요청으로 처리해요("회의록", "수업", "인터뷰" 같은 말이 있으면 알맞은 노트 형식을 골라요).\n/jobs 최근 작업 10개 보기\n/lang zh|en|ja|ko|fr|es|de 언어 변경',
        'open_btn': 'Glaud에서 열기',
        'received': '"{name}"({size}) 파일을 받았어요. 약 {eta}분 걸릴 예정이고, 끝나면 알려 드릴게요.',
        'duplicate': '방금 같은 파일을 이미 보내셨어요("{name}", 상태: {status}). 중복해서 처리하지 않아요.',
        'unsupported': '이 파일 형식은 처리할 수 없어요. 오디오, 음성 메시지 또는 동영상 파일을 보내 주세요.',
        'too_large': '파일이 너무 커요(최대 {limit}).',
        'dl_failed': '파일을 가져오지 못했어요. 잠시 후 다시 보내 주세요.',
        'text_hint': '녹음, 음성 메시지 또는 동영상 파일을 보내 주세요. 도움말은 /help 를 보내 주세요.',
        'refusal': '죄송해요. Glaud는 지금은 초대받은 사용자만 이용할 수 있어서 파일을 처리할 수 없어요.',
        'jobs_head': '최근 작업:',
        'jobs_none': '아직 작업이 없어요. 녹음을 보내면 시작돼요.',
        'lang_set': '언어를 한국어로 변경했어요.',
        'lang_usage': '사용법: /lang zh|en|ja|ko|fr|es|de',
        'done_head': '"{name}" 처리가 끝났어요.',
        'done_nonotes': '전사본을 첨부했어요.',
        'warn_analysis': '참고: 지금은 노트를 만들 수 없어서 전사본만 보내 드려요.',
        'warn_no_speech': '이 녹음에서 음성이 감지되지 않아 전사본이 없어요.',
        'notes_head': '"{name}"의 새 노트가 만들어졌어요.',
        'failed_head': '"{name}" 처리에 실패했어요.',
        'transcript_caption': '전사본',
        'welcome_t': '안녕하세요, Glaud 전사입니다.\n녹음, 음성 메시지, 동영상, 회의 파일(최대 2 GB)을 그대로 보내 주세요. 글로 옮기고 화자를 구분한 뒤, 완료되면 전사본을 보내 드려요.\n\n명령어: /jobs 최근 작업, /lang zh|en|ja|ko|fr|es|de 언어 변경, /help 도움말.',
        'help_t': '녹음, 음성 메시지, 동영상, 회의 파일을 보내거나 전달해 주세요. 완료되면 화자가 구분된 전사본을 받아요.\n/jobs 최근 작업 10개 보기\n/lang zh|en|ja|ko|fr|es|de 언어 변경',
        'done_meta': '길이 {dur} · 화자 {n}명',
        'preview_head': '앞부분 미리보기:',
    },
    'fr': {
        'welcome': "Bonjour, je suis Glaud.\nEnvoyez-moi un enregistrement, un message vocal, une vidéo ou un fichier de réunion (2 Go maximum) : je le transcris, je distingue les intervenants et je rédige des notes.\nVous pouvez ajouter une légende avec votre demande, par exemple « rédigez un compte rendu de réunion » ou « à quoi le client s'est-il opposé ? ».\n\nCommandes : /jobs tâches récentes, /lang zh|en|ja|ko|fr|es|de changer de langue, /help aide.",
        'help': 'Envoyez ou transférez un enregistrement, un message vocal, une vidéo ou un fichier de réunion. Votre légende est traitée comme votre demande (des mots comme « compte rendu », « cours » ou « entretien » choisissent le style de notes correspondant).\n/jobs affiche vos 10 dernières tâches\n/lang zh|en|ja|ko|fr|es|de change la langue',
        'open_btn': 'Ouvrir dans Glaud',
        'received': "J'ai bien reçu « {name} » ({size}). Durée estimée : environ {eta} min ; je vous préviendrai à la fin.",
        'duplicate': "Vous venez d'envoyer ce même fichier (« {name} », statut : {status}) ; je ne le traite pas deux fois.",
        'unsupported': 'Je ne peux pas traiter ce type de fichier. Envoyez un fichier audio, un message vocal ou une vidéo.',
        'too_large': 'Le fichier est trop volumineux (limite : {limit}).',
        'dl_failed': "Je n'ai pas pu récupérer ce fichier. Réessayez de l'envoyer un peu plus tard.",
        'text_hint': "Envoyez-moi un enregistrement, un message vocal ou une vidéo. Envoyez /help pour obtenir de l'aide.",
        'refusal': "Désolé, Glaud est pour l'instant réservé aux utilisateurs invités ; je ne peux donc pas traiter votre fichier.",
        'jobs_head': 'Tâches récentes :',
        'jobs_none': "Aucune tâche pour l'instant. Envoyez-moi un enregistrement pour commencer.",
        'lang_set': 'Langue réglée sur le français.',
        'lang_usage': 'Utilisation : /lang zh|en|ja|ko|fr|es|de',
        'done_head': '« {name} » est terminé.',
        'done_nonotes': 'La transcription est en pièce jointe.',
        'warn_analysis': "Remarque : les notes n'ont pas pu être générées pour le moment ; voici la transcription.",
        'warn_no_speech': "Aucune parole n'a été détectée dans cet enregistrement, il n'y a donc pas de transcription.",
        'notes_head': 'Les nouvelles notes de « {name} » sont prêtes.',
        'failed_head': 'Le traitement de « {name} » a échoué.',
        'transcript_caption': 'Transcription',
        'welcome_t': 'Bonjour, je suis Glaud transcription.\nEnvoyez-moi un enregistrement, un message vocal, une vidéo ou un fichier de réunion (2 Go maximum). Je le transcris, je distingue les intervenants et je vous envoie la transcription.\n\nCommandes : /jobs tâches récentes, /lang zh|en|ja|ko|fr|es|de changer de langue, /help aide.',
        'help_t': 'Envoyez ou transférez un enregistrement, un message vocal, une vidéo ou un fichier de réunion. Vous recevez en retour une transcription avec les intervenants.\n/jobs affiche vos 10 dernières tâches\n/lang zh|en|ja|ko|fr|es|de change la langue',
        'done_meta': 'Durée {dur} · intervenants : {n}',
        'preview_head': 'Aperçu :',
    },
    'es': {
        'welcome': 'Hola, soy Glaud.\nEnvíame una grabación, un mensaje de voz, un vídeo o un archivo de reunión (hasta 2 GB) y lo transcribiré, separaré a los hablantes y redactaré notas.\nPuedes añadir un texto con tu petición, por ejemplo “conviértelo en un acta de reunión” o “¿a qué se opuso el cliente?”.\n\nComandos: /jobs tareas recientes, /lang zh|en|ja|ko|fr|es|de cambiar de idioma, /help ayuda.',
        'help': 'Envía o reenvía una grabación, un mensaje de voz, un vídeo o un archivo de reunión. El texto que añadas se trata como tu petición (palabras como “acta”, “clase” o “entrevista” eligen el estilo de notas correspondiente).\n/jobs muestra tus últimas 10 tareas\n/lang zh|en|ja|ko|fr|es|de cambia el idioma',
        'open_btn': 'Abrir en Glaud',
        'received': 'He recibido “{name}” ({size}). Tiempo estimado: unos {eta} min; te avisaré cuando termine.',
        'duplicate': 'Acabas de enviar este mismo archivo (“{name}”, estado: {status}), así que no lo proceso dos veces.',
        'unsupported': 'No puedo procesar este tipo de archivo. Envía un archivo de audio, un mensaje de voz o un vídeo.',
        'too_large': 'El archivo es demasiado grande (límite: {limit}).',
        'dl_failed': 'No pude obtener ese archivo. Inténtalo de nuevo más tarde.',
        'text_hint': 'Envíame una grabación, un mensaje de voz o un vídeo. Envía /help para ver la ayuda.',
        'refusal': 'Lo siento, Glaud solo está disponible por ahora para usuarios invitados, así que no puedo procesar tu archivo.',
        'jobs_head': 'Tareas recientes:',
        'jobs_none': 'Aún no hay tareas. Envíame una grabación para empezar.',
        'lang_set': 'Idioma cambiado a español.',
        'lang_usage': 'Uso: /lang zh|en|ja|ko|fr|es|de',
        'done_head': '“{name}” ha terminado.',
        'done_nonotes': 'La transcripción va adjunta.',
        'warn_analysis': 'Aviso: no se pudieron generar las notas por ahora; aquí tienes la transcripción.',
        'warn_no_speech': 'No se detectó voz en esta grabación, así que no hay transcripción.',
        'notes_head': 'Ya están listas las notas nuevas de “{name}”.',
        'failed_head': 'Error al procesar “{name}”.',
        'transcript_caption': 'Transcripción',
        'welcome_t': 'Hola, soy Glaud transcripción.\nEnvíame una grabación, un mensaje de voz, un vídeo o un archivo de reunión (hasta 2 GB). La transcribiré, separaré a los hablantes y te enviaré la transcripción.\n\nComandos: /jobs tareas recientes, /lang zh|en|ja|ko|fr|es|de cambiar de idioma, /help ayuda.',
        'help_t': 'Envía o reenvía una grabación, un mensaje de voz, un vídeo o un archivo de reunión. Recibirás una transcripción con los hablantes.\n/jobs muestra tus últimas 10 tareas\n/lang zh|en|ja|ko|fr|es|de cambia el idioma',
        'done_meta': 'Duración {dur} · hablantes: {n}',
        'preview_head': 'Vista previa:',
    },
    'de': {
        'welcome': 'Hallo, ich bin Glaud.\nSchick mir eine Aufnahme, Sprachnachricht, ein Video oder eine Besprechungsdatei (bis 2 GB). Ich transkribiere sie, trenne die Sprecher und schreibe Notizen.\nDu kannst eine Bildunterschrift mit deinem Wunsch hinzufügen, z. B. „Mach ein Besprechungsprotokoll daraus“ oder „Wogegen hatte der Kunde Einwände?“.\n\nBefehle: /jobs letzte Aufträge, /lang zh|en|ja|ko|fr|es|de Sprache wechseln, /help Hilfe.',
        'help': 'Sende oder leite eine Aufnahme, Sprachnachricht, ein Video oder eine Besprechungsdatei weiter. Deine Bildunterschrift gilt als dein Wunsch (Wörter wie „Protokoll“, „Unterricht“ oder „Interview“ wählen den passenden Notizstil).\n/jobs zeigt deine letzten 10 Aufträge\n/lang zh|en|ja|ko|fr|es|de wechselt die Sprache',
        'open_btn': 'In Glaud öffnen',
        'received': 'Ich habe „{name}“ ({size}) erhalten. Voraussichtlich dauert es etwa {eta} Min.; ich melde mich, sobald es fertig ist.',
        'duplicate': 'Du hast genau diese Datei gerade erst gesendet („{name}“, Status: {status}), ich verarbeite sie nicht doppelt.',
        'unsupported': 'Diesen Dateityp kann ich nicht verarbeiten. Bitte sende eine Audiodatei, Sprachnachricht oder Videodatei.',
        'too_large': 'Die Datei ist zu groß (Limit: {limit}).',
        'dl_failed': 'Ich konnte die Datei nicht abrufen. Bitte sende sie später noch einmal.',
        'text_hint': 'Bitte sende mir eine Aufnahme, Sprachnachricht oder Videodatei. Mit /help bekommst du Hilfe.',
        'refusal': 'Entschuldige, Glaud ist vorerst nur für eingeladene Nutzer offen, daher kann ich deine Datei nicht verarbeiten.',
        'jobs_head': 'Letzte Aufträge:',
        'jobs_none': 'Noch keine Aufträge. Schick mir eine Aufnahme, dann geht es los.',
        'lang_set': 'Sprache auf Deutsch umgestellt.',
        'lang_usage': 'Verwendung: /lang zh|en|ja|ko|fr|es|de',
        'done_head': '„{name}“ ist fertig.',
        'done_nonotes': 'Das Transkript ist angehängt.',
        'warn_analysis': 'Hinweis: Die Notizen konnten gerade nicht erstellt werden; hier ist das Transkript.',
        'warn_no_speech': 'In dieser Aufnahme wurde keine Sprache erkannt, daher gibt es kein Transkript.',
        'notes_head': 'Neue Notizen für „{name}“ sind fertig.',
        'failed_head': 'Die Verarbeitung von „{name}“ ist fehlgeschlagen.',
        'transcript_caption': 'Transkript',
        'welcome_t': 'Hallo, ich bin Glaud Transkription.\nSchick mir eine Aufnahme, Sprachnachricht, ein Video oder eine Besprechungsdatei (bis 2 GB). Ich transkribiere sie, trenne die Sprecher und sende dir das Transkript.\n\nBefehle: /jobs letzte Aufträge, /lang zh|en|ja|ko|fr|es|de Sprache wechseln, /help Hilfe.',
        'help_t': 'Sende oder leite eine Aufnahme, Sprachnachricht, ein Video oder eine Besprechungsdatei weiter. Du bekommst ein Transkript mit Sprechern zurück.\n/jobs zeigt deine letzten 10 Aufträge\n/lang zh|en|ja|ko|fr|es|de wechselt die Sprache',
        'done_meta': 'Dauer {dur} · Sprecher: {n}',
        'preview_head': 'Vorschau:',
    },
}


def T(lang: str, key: str, **kw) -> str:
    return TEXT.get(lang, TEXT['zh'])[key].format(**kw)


def human_size(n) -> str:
    n = float(n or 0)
    for unit in ('B', 'KB', 'MB', 'GB'):
        if n < 1024 or unit == 'GB':
            return f'{n:.0f} {unit}' if unit == 'B' else f'{n:.1f} {unit}'
        n /= 1024
    return f'{n:.1f} GB'


PREVIEW_UTTERANCES = 10
PREVIEW_CAP = 1500


def clock(seconds) -> str:
    s = max(0, int(seconds or 0))
    return f'{s // 3600}:{s // 60 % 60:02d}:{s % 60:02d}' if s >= 3600 else f'{s // 60:02d}:{s % 60:02d}'


def read_utterances(jdir: Path) -> list:
    raw = _safe_read_json(jdir / 'result' / 'utterances.json', [], 64 * 1024 * 1024)
    if isinstance(raw, dict):
        raw = raw.get('utterances', [])
    return [u for u in raw if isinstance(u, dict)] if isinstance(raw, list) else []


def read_speaker_names(jdir: Path) -> dict:
    raw = _safe_read_json(jdir / 'speakers.json', {})
    return {k: v for k, v in raw.items() if isinstance(k, str) and isinstance(v, str)} if isinstance(raw, dict) else {}


def transcript_preview(jdir: Path) -> tuple[str, int]:
    """(first utterances as `[mm:ss] Speaker: text` lines within PREVIEW_CAP chars, number of speakers)."""
    utts = [u for u in read_utterances(jdir) if isinstance(u.get('text'), str) and u['text'].strip()]
    names = read_speaker_names(jdir)
    speakers = {u.get('speaker') for u in utts if isinstance(u.get('speaker'), str)}
    lines, used = [], 0
    for u in utts[:PREVIEW_UTTERANCES]:
        sp = u.get('speaker') if isinstance(u.get('speaker'), str) else ''
        start = u.get('start') if isinstance(u.get('start'), (int, float)) else 0
        line = f"[{clock(start)}] {names.get(sp) or sp}: {' '.join(u['text'].split())}"
        if used + len(line) + 1 > PREVIEW_CAP:
            room = PREVIEW_CAP - used - 2
            if room > 40:
                lines.append(line[:room] + '…')
            break
        lines.append(line)
        used += len(line) + 1
    return '\n'.join(lines), len(speakers)


def web_app_markup(public_url: str, job_id: str, lang: str) -> dict | None:
    if not public_url:
        return None
    return {'inline_keyboard': [[{'text': T(lang, 'open_btn'), 'web_app': {'url': f'{public_url}#/job/{job_id}'}}]]}


class ApiError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


# ---------------------------------------------------------------- helpers on disk

def mkdir_private(base: Path, *parts: str) -> Path:
    p = base
    for part in parts:
        p = p / part
        p.mkdir(mode=0o700, exist_ok=True)
        os.chmod(p, 0o700)
    return p


def hash_file(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    total = 0
    with open(path, 'rb') as inp:
        while True:
            chunk = inp.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            h.update(chunk)
    return h.hexdigest(), total


def move_with_hash(src: Path, dest: Path, max_bytes: int) -> tuple[str, int]:
    """Move a received Bot API file into the job (rename: same filesystem, so a 2 GB file is never
    stored twice), then hash it in place. Falls back to copy-then-unlink across filesystems.
    `src` must already have passed map_tgapi_path (realpath containment)."""
    st = os.lstat(src)
    if not stat.S_ISREG(st.st_mode):
        raise OSError('not-a-regular-file')
    if st.st_size > max_bytes:
        raise ValueError('too-large')
    if os.path.lexists(dest):
        raise FileExistsError(str(dest))
    try:
        os.rename(src, dest)
    except OSError:
        result = copy_with_hash(src, dest, max_bytes)
        try:
            os.unlink(src)
        except OSError:
            pass
        return result
    try:
        os.chmod(dest, 0o600)
    except OSError:
        pass
    sha, total = hash_file(dest)
    if total > max_bytes:
        raise ValueError('too-large')
    return sha, total


def copy_with_hash(src: Path, dest: Path, max_bytes: int) -> tuple[str, int]:
    h = hashlib.sha256()
    total = 0
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as out, open(src, 'rb') as inp:
        while True:
            chunk = inp.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError('too-large')
            h.update(chunk)
            out.write(chunk)
        out.flush()
        os.fsync(out.fileno())
    return h.hexdigest(), total


def _safe_read_json(path: Path, default=None, max_bytes: int = gc.MAX_JSON):
    try:
        return gc.read_json(path, default, max_bytes)
    except (ValueError, OSError):
        return default


def media_default_name(kind: str, mime: str) -> str:
    ext = {'voice': 'ogg', 'video_note': 'mp4', 'video': 'mp4', 'audio': 'mp3'}.get(kind, 'bin')
    m = (mime or '').lower()
    for key, e in (('mpeg', 'mp3'), ('mp4', 'm4a' if m.startswith('audio') else 'mp4'), ('ogg', 'ogg'), ('wav', 'wav'),
                   ('webm', 'webm'), ('flac', 'flac'), ('aac', 'aac'), ('quicktime', 'mov')):
        if key in m:
            ext = e
            break
    return f'{kind}.{ext}'


def extract_media(msg: dict):
    for kind in ('audio', 'voice', 'video', 'video_note', 'document'):
        m = msg.get(kind)
        if isinstance(m, dict) and isinstance(m.get('file_id'), str) and m['file_id']:
            return kind, m
    return None


# ---------------------------------------------------------------- the app

class App:
    def __init__(self, cfg: dict, api: BotApi | None = None, static_dir: Path | None = None, poll_timeout: int = 50):
        self.cfg = cfg
        self.data: Path = cfg['data']
        self.token: str = cfg['bot_token']
        self.public_url: str = cfg['public_url']
        self.notes: bool = bool(cfg.get('notes_enabled'))   # off: transcript only, nothing mentions notes
        self.api = api or BotApi(cfg['botapi_root'], cfg['bot_token'])
        self.static_dir = Path(static_dir) if static_dir else STATIC_DIR
        self.poll_timeout = poll_timeout
        self.stop = threading.Event()
        self.state_lock = threading.Lock()
        self.state_path = self.data / 'bot-state.json'
        self.recent_ids: collections.deque = collections.deque(maxlen=1000)
        self.reset_times: collections.deque = collections.deque(maxlen=10)
        self.redeliver_sleep = 5.0
        self.menu_done = False
        self._ob: dict[str, dict] = {}
        self.server: ThreadingHTTPServer | None = None
        self.members = Members(self.data, cfg.get('member_limit', 3))
        self.browser = Browser(self)

    # ---- state
    def load_state(self) -> dict:
        st = _safe_read_json(self.state_path, None)
        if not isinstance(st, dict):
            st = {}
        if not isinstance(st.get('offset'), int) or isinstance(st.get('offset'), bool):
            st['offset'] = None
        for k in ('refusals', 'lang'):
            if not isinstance(st.get(k), dict):
                st[k] = {}
        return st

    def update_state(self, fn) -> dict:
        with self.state_lock:
            st = self.load_state()
            fn(st)
            gc.atomic_write_json(self.state_path, st)
            return st

    def set_offset(self, offset) -> None:
        self.update_state(lambda st: st.__setitem__('offset', offset))

    # ---- allowlist, language
    def is_allowed(self, tg_id: int) -> bool:
        if self.cfg.get('invite_only'):
            return self.members.by_telegram(tg_id) is not None
        for name in ('allowlist.json', 'manual-allowlist.json'):
            obj = _safe_read_json(self.data / name, {})
            users = obj.get('users') if isinstance(obj, dict) else None
            if isinstance(users, list) and any(isinstance(u, int) and not isinstance(u, bool) and u == tg_id for u in users):
                return True
        return False

    def user_lang(self, uid: str, language_code: str | None = None) -> str:
        preferred = self.members.preferences(uid)['language']
        if preferred:
            return preferred
        chosen = self.load_state()['lang'].get(uid)
        if chosen in gc.LANGS:
            return chosen
        return gc.lang_from_telegram(language_code)

    # ---- bot: sending helpers
    def reply(self, chat_id: int, text: str, markup: dict | None = None) -> bool:
        try:
            self.api.send_message(chat_id, text, markup)
            return True
        except BotApiError as e:
            log('send-failed', code=e.code)
            return False

    # ---- bot: updates
    def ensure_menu(self) -> None:
        if self.menu_done or not self.public_url:
            return
        if self.load_state().get('menu_url') == self.public_url:
            self.menu_done = True
            return
        try:
            self.api.call('setChatMenuButton', {'menu_button': {'type': 'web_app', 'text': 'Glaud', 'web_app': {'url': self.public_url}}})
        except BotApiError as e:
            log('menu-failed', code=e.code)
            return
        self.update_state(lambda st: st.__setitem__('menu_url', self.public_url))
        self.menu_done = True
        log('menu-set')

    def poll_once(self) -> int:
        """One getUpdates round. Returns the number of updates handled."""
        st = self.load_state()
        offset = st['offset']
        updates = self.api.get_updates(offset, self.poll_timeout, ['message', 'callback_query'])
        ids = sorted(u['update_id'] for u in updates if isinstance(u, dict) and isinstance(u.get('update_id'), int))
        if not ids:
            return 0
        fresh = [i for i in ids if i not in self.recent_ids]
        if not fresh:
            # Server keeps re-delivering what we already handled (the 2026-11-17 loop): back off, never reprocess.
            log('redelivery', count=len(ids))
            self.stop.wait(self.redeliver_sleep)
            return 0
        if offset is not None and fresh[0] < offset:
            # Stored offset is above the server's ids (server switched or state is stale): reset instead of looping.
            log('offset-reset', stored=offset, server_min=fresh[0])
            self.reset_times.append(time.time())
            offset = None
            self.set_offset(None)
            if len(self.reset_times) >= 4 and self.reset_times[-1] - self.reset_times[-4] < 60:
                self.stop.wait(self.redeliver_sleep)
        handled = 0
        for u in sorted((u for u in updates if isinstance(u, dict) and u.get('update_id') in fresh), key=lambda x: x['update_id']):
            n = u['update_id']
            if n in self.recent_ids or (offset is not None and n < offset):
                continue
            self.recent_ids.append(n)
            try:
                self.handle_update(u)
            except Exception as e:  # noqa: BLE001  a poison update must not stall the queue
                log('update-error', upd=n, err=type(e).__name__)
            offset = n + 1
            self.set_offset(offset)
            handled += 1
            if self.stop.is_set():
                break
        return handled

    def handle_update(self, u: dict) -> None:
        upd = u.get('update_id')
        if isinstance(u.get('message'), dict):
            self.handle_message(u['message'], upd)
        elif isinstance(u.get('callback_query'), dict):
            cq = u['callback_query']
            approved = False
            if str(cq.get('data', '')).startswith('glaudweb:'):
                approved = self.browser.approve(cq)
            if isinstance(cq.get('id'), str):
                try:
                    answer = {'callback_query_id': cq['id']}
                    if approved:
                        answer['text'] = 'Signed in. Return to your browser.'
                    self.api.call('answerCallbackQuery', answer)
                except BotApiError:
                    pass
            log('callback', upd=upd)
        else:
            log('ignored', upd=upd, why='update-type')

    def handle_message(self, msg: dict, upd) -> None:
        chat = msg.get('chat') if isinstance(msg.get('chat'), dict) else {}
        frm = msg.get('from') if isinstance(msg.get('from'), dict) else {}
        if chat.get('type') != 'private':
            log('ignored', upd=upd, why='not-private')
            return
        tg_id, chat_id = frm.get('id'), chat.get('id')
        if frm.get('is_bot') or not isinstance(tg_id, int) or not isinstance(chat_id, int) or isinstance(tg_id, bool):
            log('ignored', upd=upd, why='bad-sender')
            return
        uid = gc.uid_for(tg_id)
        lang = self.user_lang(uid, frm.get('language_code'))
        if not self.is_allowed(tg_id):
            self.refuse_once(uid, chat_id, lang, upd)
            return
        text = msg.get('text') if isinstance(msg.get('text'), str) else None
        if text and text.startswith('/'):
            self.handle_command(text, chat_id, uid, lang, upd)
            return
        media = extract_media(msg)
        if media:
            self.handle_media(msg, media[0], media[1], chat_id, uid, lang, upd)
        elif text:
            log('text', upd=upd, uid=uid)
            self.reply(chat_id, T(lang, 'text_hint'))
        else:
            log('unsupported', upd=upd, uid=uid)
            self.reply(chat_id, T(lang, 'unsupported'))

    def refuse_once(self, uid: str, chat_id: int, lang: str, upd) -> None:
        today = time.strftime('%Y-%m-%d', time.gmtime())
        send = False

        def mut(st):
            nonlocal send
            if st['refusals'].get(uid) != today:
                st['refusals'] = {k: v for k, v in st['refusals'].items() if v == today}
                st['refusals'][uid] = today
                send = True

        self.update_state(mut)
        log('refused', upd=upd, uid=uid, replied=send)
        if send:
            self.reply(chat_id, T(lang, 'refusal'))

    def handle_command(self, text: str, chat_id: int, uid: str, lang: str, upd) -> None:
        head, _, arg = text.strip().partition(' ')
        cmd = head.split('@')[0].lower()
        arg = arg.strip().lower()
        log('command', upd=upd, uid=uid, cmd=cmd[:12])
        if cmd == '/start':
            if arg.startswith('web_'):
                self.browser.bot_start(arg[4:], chat_id, uid, lang)
            else:
                self.reply(chat_id, T(lang, 'welcome' if self.notes else 'welcome_t'), web_app_markup_menu(self.public_url, lang))
        elif cmd == '/help':
            self.reply(chat_id, T(lang, 'help' if self.notes else 'help_t'))
        elif cmd == '/jobs':
            lines = []
            for p in gc.user_jobs(self.data, uid)[:10]:
                meta = _safe_read_json(p / 'meta.json', None)
                if isinstance(meta, dict):
                    name = str((meta.get('source') or {}).get('name') or '')[:40]
                    lines.append(f"{p.name}  {name}  [{STATUS_LABEL[lang].get(meta.get('status'), meta.get('status'))}]")
            self.reply(chat_id, (T(lang, 'jobs_head') + '\n' + '\n'.join(lines)) if lines else T(lang, 'jobs_none'),
                       web_app_markup_menu(self.public_url, lang) if lines else None)
        elif cmd == '/lang':
            new_lang = gc.normalize_lang(arg)
            if new_lang:
                self.update_state(lambda st: st['lang'].__setitem__(uid, new_lang))
                self.members.save_preferences(uid, {'language': new_lang})
                self.reply(chat_id, T(new_lang, 'lang_set'))
            else:
                self.reply(chat_id, T(lang, 'lang_usage'))
        else:
            self.reply(chat_id, T(lang, 'help' if self.notes else 'help_t'))

    def find_duplicate(self, uid: str, sha: str, exclude: str) -> dict | None:
        now = time.time()
        for p in gc.user_jobs(self.data, uid)[:50]:
            if p.name == exclude:
                continue
            meta = _safe_read_json(p / 'meta.json', None)
            if not isinstance(meta, dict):
                continue
            t = iso_to_epoch(meta.get('created_at'))
            if t is not None and now - t > DUP_WINDOW:
                break  # newest first: everything after is older
            if (meta.get('source') or {}).get('sha256') == sha:
                return meta
        return None

    def handle_media(self, msg: dict, kind: str, m: dict, chat_id: int, uid: str, lang: str, upd) -> None:
        caption = (msg.get('caption') or '').strip()[:1000] if isinstance(msg.get('caption'), str) else ''
        ask = caption or None
        mime = m.get('mime_type') if isinstance(m.get('mime_type'), str) else ''
        fname = m.get('file_name') if isinstance(m.get('file_name'), str) else ''
        if kind == 'document':
            ext = fname.rsplit('.', 1)[-1].lower() if '.' in fname else ''
            if not (mime.lower().startswith(('audio/', 'video/')) or ext in gc.INTAKE_EXTS):
                log('unsupported', upd=upd, uid=uid)
                self.reply(chat_id, T(lang, 'unsupported'))
                return
        max_bytes = self.cfg['max_bytes']
        size = m.get('file_size')
        if isinstance(size, int) and size > max_bytes:
            self.reply(chat_id, T(lang, 'too_large', limit=human_size(max_bytes)))
            return
        try:
            info = self.api.call('getFile', {'file_id': m['file_id']})
        except BotApiError as e:
            log('getfile-failed', upd=upd, uid=uid, code=e.code)
            self.reply(chat_id, T(lang, 'dl_failed'))
            return
        src = map_tgapi_path(info.get('file_path') if isinstance(info, dict) else None, self.cfg['tgapi_dir'])
        if src is None or not src.is_file():
            log('path-refused', upd=upd, uid=uid)
            self.reply(chat_id, T(lang, 'dl_failed'))
            return
        name = gc.safe_name(fname) if fname else media_default_name(kind, mime)
        if '.' not in name:
            name += src.suffix.lower()[:9] or '.' + media_default_name(kind, mime).rsplit('.', 1)[-1]
        job_id = gc.new_job_id()
        jdir = gc.job_dir(self.data, uid, job_id)
        mkdir_private(self.data, 'users', uid, 'jobs', job_id, 'source')
        created = False
        try:
            try:
                with self.browser.storage_lock:
                    check_storage(self.cfg, uid, src.stat().st_size)
                    sha, nbytes = move_with_hash(src, jdir / 'source' / name, max_bytes)
            except StorageError:
                src.unlink(missing_ok=True)
                self.reply(chat_id, '存储空间已满，请删除旧录音或等待自动清理。' if lang == 'zh' else
                           'Storage is full. Delete an older recording or wait for automatic cleanup.')
                return
            except ValueError:
                self.reply(chat_id, T(lang, 'too_large', limit=human_size(max_bytes)))
                return
            except OSError as e:
                log('intake-failed', upd=upd, uid=uid, err=type(e).__name__)
                self.reply(chat_id, T(lang, 'dl_failed'))
                return
            dup = self.find_duplicate(uid, sha, job_id)
            if dup:
                log('duplicate', upd=upd, uid=uid, job=dup.get('job_id'))
                self.reply(chat_id, T(lang, 'duplicate', name=(dup.get('source') or {}).get('name', name),
                                      status=STATUS_LABEL[lang].get(dup.get('status'), dup.get('status'))))
                return
            duration = m.get('duration') if isinstance(m.get('duration'), (int, float)) and not isinstance(m.get('duration'), bool) else None
            eta = gc.eta_minutes(nbytes, duration)
            meta = gc.new_meta(
                job_id=job_id, uid=uid, chat_id=chat_id, lang=lang, ask=ask, style=style_from_caption(ask), eta=eta,
                source={'name': name, 'file': f'source/{name}', 'bytes': nbytes, 'sha256': sha, 'kind': kind,
                        'mime': mime or None, 'received_at': gc.now_iso()})
            with gc.job_lock(jdir):
                gc.atomic_write_json(jdir / 'meta.json', meta)
            gc.enqueue(self.data, uid, job_id, 'transcribe')
            created = True
        finally:
            if not created:
                shutil.rmtree(jdir, ignore_errors=True)
        log('job-created', upd=upd, uid=uid, job=job_id, kind=kind, style=meta['style'])
        if self.reply(chat_id, T(lang, 'received', name=name, size=human_size(nbytes), eta=eta)):
            try:
                gc.update_meta(jdir, lambda mt: mt['notify'].__setitem__('received_sent', True))
            except (FileNotFoundError, ValueError):
                pass

    # ---- outbox
    def outbox_once(self) -> int:
        now = time.time()
        done = 0
        live = set()
        for p in gc.list_outbox(self.data):
            live.add(p.name)
            st = self._ob.setdefault(p.name, {'tries': 0, 'next': 0.0, 'steps': set()})
            if st['next'] > now:
                continue
            if self._handle_event(p, st, now):
                done += 1
        for k in [k for k in self._ob if k not in live]:
            del self._ob[k]
        return done

    def _drop(self, p: Path, why: str, jdir: Path | None = None, event: str | None = None) -> None:
        log('outbox-drop', why=why, ev=event)
        if jdir is not None and event:
            try:
                gc.update_meta(jdir, lambda mt: mt['notify'].__setitem__(f'{event}_dropped', why))
            except (FileNotFoundError, ValueError):
                pass
        try:
            p.unlink()
        except FileNotFoundError:
            pass

    def _handle_event(self, p: Path, st: dict, now: float) -> bool:
        try:
            ev = gc.read_json(p)
        except FileNotFoundError:
            return False
        except (ValueError, OSError):
            self._drop(p, 'unreadable')
            return False
        if (not isinstance(ev, dict) or ev.get('event') not in gc.EVENTS or not isinstance(ev.get('user'), str)
                or not isinstance(ev.get('job_id'), str)):
            self._drop(p, 'malformed')
            return False
        try:
            jdir = gc.job_dir(self.data, ev['user'], ev['job_id'])
        except ValueError:
            self._drop(p, 'bad-id')
            return False
        meta = _safe_read_json(jdir / 'meta.json', None)
        if not isinstance(meta, dict):
            self._drop(p, 'job-gone', event=None)
            return False
        t0 = iso_to_epoch(ev.get('at'))
        if t0 is None:
            try:
                t0 = p.stat().st_mtime
            except OSError:
                t0 = now
        if now - t0 > OUTBOX_MAX_AGE:
            self._drop(p, 'expired', jdir, ev['event'])
            return False
        try:
            self._deliver(ev, jdir, meta, st)
        except BotApiError as e:
            st['tries'] += 1
            if e.permanent:
                self._drop(p, f'permanent-{e.code}', jdir, ev['event'])
                return False
            st['next'] = now + ((e.retry_after or 1) + 1 if e.code == 429 else min(900, 5 * 2 ** min(st['tries'], 8)))
            log('outbox-retry', job=ev['job_id'], ev=ev['event'], code=e.code, tries=st['tries'])
            return False
        except Exception as e:  # noqa: BLE001
            st['tries'] += 1
            st['next'] = now + min(900, 5 * 2 ** min(st['tries'], 8))
            log('outbox-error', job=ev['job_id'], ev=ev['event'], err=type(e).__name__)
            return False
        flag = {'done': 'done_sent', 'failed': 'failed_sent', 'notes': 'notes_sent'}[ev['event']]
        try:
            if ev['event'] == 'notes':
                gc.update_meta(jdir, lambda mt: mt['notify'].__setitem__(flag, int(mt['notify'].get(flag) or 0) + 1))
            else:
                gc.update_meta(jdir, lambda mt: mt['notify'].__setitem__(flag, True))
        except (FileNotFoundError, ValueError):
            pass
        try:
            p.unlink()
        except FileNotFoundError:
            pass
        log('outbox-sent', job=ev['job_id'], ev=ev['event'])
        return True

    def _summary_for(self, jdir: Path, meta: dict, note_file: str | None) -> str:
        notes = [n for n in (meta.get('notes') or []) if isinstance(n, dict)]
        if not notes:
            return ''
        entry = notes[0]
        if note_file:
            entry = next((n for n in notes if n.get('file') == note_file), notes[-1])
        s = entry.get('summary')
        if isinstance(s, str) and s.strip():
            return s.strip()[:SUMMARY_CAP]
        return self._read_note(jdir, entry)[:SUMMARY_CAP].strip()

    @staticmethod
    def _read_note(jdir: Path, entry: dict, cap: int = 1024 * 1024) -> str:
        f = entry.get('file')
        if not isinstance(f, str):
            return ''
        notes_dir = (jdir / 'notes').resolve()
        p = (jdir / f).resolve()
        try:
            p.relative_to(notes_dir)
            with open(p, 'rb') as fh:
                return fh.read(cap).decode('utf-8', 'replace')
        except (ValueError, OSError):
            return ''

    def _send_step(self, st: dict, step: str, fn) -> None:
        if step not in st['steps']:
            fn()
            st['steps'].add(step)

    def _deliver(self, ev: dict, jdir: Path, meta: dict, st: dict) -> None:
        if (meta.get('notify') or {}).get('web_only'):
            return  # Browser uploads report completion in the browser.
        lang = meta.get('lang') if meta.get('lang') in gc.LANGS else 'zh'
        chat_id = meta['chat_id']
        name = str((meta.get('source') or {}).get('name') or meta['job_id'])
        job_id = meta['job_id']
        markup = web_app_markup(self.public_url, job_id, lang)
        event = ev['event']
        if event == 'failed':
            code = str(meta.get('error') or (ev.get('params') or {}).get('error') or 'internal')
            body = ERROR_TEXT[lang].get(code, ERROR_TEXT[lang]['internal'])
            self._send_step(st, 'msg', lambda: self.api.send_message(chat_id, T(lang, 'failed_head', name=name) + '\n' + body))
            return
        params = ev.get('params') if isinstance(ev.get('params'), dict) else {}
        summary = self._summary_for(jdir, meta, params.get('note_file') if event == 'notes' else None)
        if event == 'done':
            warnings = meta.get('warnings') or []
            if 'no-speech' in warnings:
                parts = [T(lang, 'done_head', name=name), T(lang, 'warn_no_speech')]
            elif not self.notes:
                preview, n = transcript_preview(jdir)
                if isinstance(meta.get('speakers'), int) and not isinstance(meta.get('speakers'), bool):
                    n = meta['speakers']
                parts = [T(lang, 'done_head', name=name), T(lang, 'done_meta', dur=clock(meta.get('duration_s')), n=n),
                         (T(lang, 'preview_head') + '\n' + preview) if preview else T(lang, 'done_nonotes')]
            else:
                parts = [T(lang, 'done_head', name=name), summary or T(lang, 'done_nonotes')]
                if 'analysis-unavailable' in warnings:
                    parts.append(T(lang, 'warn_analysis'))
        else:
            parts = [T(lang, 'notes_head', name=name), summary]
        text = '\n\n'.join(x for x in parts if x)[:4000]

        def send_msg():
            try:
                self.api.send_message(chat_id, text, markup)
            except BotApiError as e:
                if e.code == 400 and markup:  # e.g. button URL rejected: still deliver the text
                    self.api.send_message(chat_id, text)
                else:
                    raise

        self._send_step(st, 'msg', send_msg)
        if event == 'done':
            def send_doc():
                tp = jdir / 'result' / 'transcript.txt'
                try:
                    with open(tp, 'rb') as fh:
                        data = fh.read(50 * 1024 * 1024)
                except OSError:
                    return
                if not data.strip():
                    return  # no speech: Telegram refuses an empty document
                self.api.send_document(chat_id, data, 'transcript.txt', T(lang, 'transcript_caption'))
            self._send_step(st, 'doc', send_doc)

    # ---- threads
    def poll_loop(self) -> None:
        backoff = 1.0
        while not self.stop.is_set():
            try:
                self.ensure_menu()
                self.poll_once()
                backoff = 1.0
            except BotApiError as e:
                wait = (e.retry_after or 1) + 1 if e.code == 429 else backoff
                log('poll-error', code=e.code)
                backoff = min(30.0, backoff * 2)
                self.stop.wait(wait)
            except Exception as e:  # noqa: BLE001
                log('poll-crash', err=type(e).__name__)
                self.stop.wait(backoff)
                backoff = min(30.0, backoff * 2)

    def outbox_loop(self) -> None:
        while not self.stop.is_set():
            try:
                self.outbox_once()
            except Exception as e:  # noqa: BLE001
                log('outbox-crash', err=type(e).__name__)
            self.stop.wait(3.0)

    def make_server(self, host: str | None = None, port: int | None = None) -> ThreadingHTTPServer:
        handler = type('GlaudHandler', (Handler,), {'app': self})
        srv = ThreadingHTTPServer((host or self.cfg['http_host'], self.cfg['http_port'] if port is None else port), handler)
        srv.daemon_threads = True
        self.server = srv
        return srv

    def run(self) -> int:
        gc.ensure_dirs(self.data)
        srv = self.make_server()
        threads = [
            threading.Thread(target=self.poll_loop, name='poller', daemon=True),
            threading.Thread(target=self.outbox_loop, name='outbox', daemon=True),
            threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.5}, name='http', daemon=True),
        ]
        for t in threads:
            t.start()
        log('started', http=f'{srv.server_address[0]}:{srv.server_address[1]}', public=bool(self.public_url))
        self.stop.wait()
        log('stopping')
        srv.shutdown()
        srv.server_close()
        for t in threads:
            t.join(timeout=5)
        return 0


def web_app_markup_menu(public_url: str, lang: str) -> dict | None:
    if not public_url:
        return None
    return {'inline_keyboard': [[{'text': T(lang, 'open_btn'), 'web_app': {'url': public_url}}]]}


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    app: App = None  # type: ignore[assignment]  (set per server)
    server_version = 'glaud'
    sys_version = ''
    timeout = 30

    def log_message(self, *a, **k):  # noqa: D401  never log URLs (they carry tokens)
        pass

    # ---- plumbing
    def _send(self, status: int, body: bytes = b'', ctype: str = 'application/json; charset=utf-8', headers: dict | None = None):
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def _json(self, status: int, obj) -> None:
        self._send(status, json.dumps(obj, ensure_ascii=False).encode('utf-8'))

    @staticmethod
    def _encode_json(obj) -> bytes:
        return json.dumps(obj, ensure_ascii=False).encode('utf-8')

    def _drain_body(self) -> None:
        """Read a request body that no route consumed (405/401/404 answered before the body was read).
        Closing a socket with unread bytes makes the kernel send RST, which can destroy the response
        on its way to the client. Bounded, like the 413 path."""
        if getattr(self, '_body_taken', False):
            return
        self._body_taken = True
        try:
            left = min(int(self.headers.get('Content-Length') or 0), 1024 * 1024)
            while left > 0:
                chunk = self.rfile.read(min(65536, left))
                if not chunk:
                    break
                left -= len(chunk)
        except (ValueError, OSError):
            pass

    def _read_body(self) -> dict:
        self._body_taken = True
        if self.headers.get('Transfer-Encoding'):
            raise ApiError(411, 'length-required')
        cl = self.headers.get('Content-Length')
        if cl is None:
            raise ApiError(411, 'length-required')
        try:
            n = int(cl)
        except ValueError:
            raise ApiError(400, 'bad-request') from None
        if n < 0:
            raise ApiError(400, 'bad-request')
        if n > MAX_BODY:
            left = min(n, 1024 * 1024)  # drain a bounded amount so the client reliably sees the 413
            while left > 0:
                chunk = self.rfile.read(min(65536, left))
                if not chunk:
                    break
                left -= len(chunk)
            raise ApiError(413, 'too-large')
        raw = self.rfile.read(n)
        self._raw_body = raw
        if len(raw) != n:
            raise ApiError(400, 'bad-request')
        try:
            obj = json.loads(raw.decode('utf-8'))
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, 'bad-json') from None
        if not isinstance(obj, dict):
            raise ApiError(400, 'bad-json')
        return obj

    def do_GET(self):
        self._dispatch('GET')

    def do_POST(self):
        self._dispatch('POST')

    def do_DELETE(self):
        self._dispatch('DELETE')

    def do_HEAD(self):
        self._dispatch('GET', head=True)

    def do_PUT(self):
        self._dispatch('PUT')

    def _dispatch(self, method: str, head: bool = False) -> None:
        if head:
            self.command = 'HEAD'
        self._body_taken = False
        try:
            self._route(method)
        except (ApiError, WebError, MemberError, StorageError) as e:
            self._drain_body()
            self._json(e.status, {'error': e.code})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        except Exception as e:  # noqa: BLE001
            log('http-error', err=type(e).__name__)
            try:
                self._drain_body()
                self._json(500, {'error': 'internal'})
            except Exception:  # noqa: BLE001
                pass
        else:
            self._drain_body()

    # ---- routing
    def _route(self, method: str) -> None:
        sp = urlsplit(self.path)
        path = sp.path
        if path == '/glaud':
            self._send(301, b'', headers={'Location': '/glaud/'})
            return
        if not path.startswith('/glaud/'):
            raise ApiError(404, 'not-found')
        rest = path[len('/glaud/'):]
        if rest == '' or rest.startswith('static/'):
            if method != 'GET':
                raise ApiError(405, 'method-not-allowed')
            self._static('index.html' if rest == '' else rest[len('static/'):])
        elif rest.startswith('dl/'):
            if method != 'GET':
                raise ApiError(405, 'method-not-allowed')
            self._download(rest[len('dl/'):])
        elif rest.startswith('api/'):
            self._api(method, rest[len('api/'):].split('/'), parse_qs(sp.query))
        else:
            raise ApiError(404, 'not-found')

    def _static(self, name: str) -> None:
        ctype = STATIC_FILES.get(name)
        if ctype is None:
            raise ApiError(404, 'not-found')
        try:
            with open(self.app.static_dir / name, 'rb') as fh:
                body = fh.read(8 * 1024 * 1024)
        except OSError:
            raise ApiError(404, 'not-found') from None
        if name == 'index.html' and self.headers.get('X-Glaud-Browser') == '1':
            body = body.replace(b'<script src="https://telegram.org/js/telegram-web-app.js"></script>', b'')
        self._send(200, body, ctype)

    def _auth(self) -> tuple[str, dict]:
        user = verify_init_data(self.headers.get('X-Telegram-Init-Data', ''), self.app.token)
        if user is not None:
            if not self.app.is_allowed(user['id']):
                raise ApiError(403, 'not-allowed')
            return gc.uid_for(user['id']), user
        user = self.app.browser.user(self)
        if user is None:
            raise ApiError(401, 'unauthorized')
        return user.get('_uid') or gc.uid_for(user['id']), user

    def _job(self, uid: str, job_id: str) -> tuple[Path, dict]:
        try:
            jdir = gc.job_dir(self.app.data, uid, job_id)
        except ValueError:
            raise ApiError(404, 'not-found') from None
        if jdir.is_symlink() or not jdir.is_dir():
            raise ApiError(404, 'not-found')
        meta = _safe_read_json(jdir / 'meta.json', None)
        if not isinstance(meta, dict):
            raise ApiError(404, 'not-found')
        return jdir, meta

    def _api(self, method: str, segs: list[str], query: dict) -> None:
        if len(segs) == 2 and segs[0] == 'access':
            action = segs[1]
            self._need(method, 'GET' if action == 'overview' else 'POST')
            body = {}
            if method == 'POST':
                self.app.browser.csrf(self)
                body = self._read_body()
            claims = action_proof(self.headers.get('X-Glaud-Email-Proof', ''), self.app.cfg.get('email_public_key'),
                                  'request' if action == 'submit' else 'site-admin', method,
                                  '/glaud/api/access/' + action, self._raw_body if method == 'POST' else b'')
            access = Access(self.app.members)
            if action == 'overview':
                value = access.overview()
            elif action == 'member':
                actor = next((self.app.members.get(m['uid']) for m in self.app.members.listing()['members'] if m['active'] and m['admin']), None)
                value = self.app.members.save_member(actor, body)
            else:
                value = access.change(action, body, claims['email'])
            self._json(200, value)
            return
        if segs == ['auth', 'email', 'eligible']:
            self._need(method, 'POST')
            self.app.browser.csrf(self)
            self._read_body()
            proof = verify_email_proof(self.headers.get('X-Glaud-Email-Proof', ''), self.app.cfg.get('email_public_key'), 'admission')
            if not proof:
                raise ApiError(401, 'unauthorized')
            self._json(200, {'allowed': self.app.members.by_email(proof['email']) is not None})
            return
        if len(segs) == 2 and segs[0] == 'auth':
            self.app.browser.auth(self, method, segs[1])
            return
        uid, user = self._auth()
        n = len(segs)
        if segs and segs[0] == 'uploads':
            self.app.browser.upload(self, method, segs, uid, user)
        elif segs == ['me']:
            self._need(method, 'GET')
            member = self.app.members.get(uid) or {}
            self._json(200, {'lang': self.app.user_lang(uid, user.get('language_code')), 'allowed': True,
                             'notes': self.app.notes, 'max_bytes': self.app.cfg['max_bytes'],
                             'admin': bool(member.get('active') and member.get('admin')), 'email': member.get('email'),
                             'preferences': self.app.members.preferences(uid),
                             'retention': {'audio_days': self.app.cfg.get('retention_days', 7),
                                           'transcript_days': self.app.cfg.get('result_retention_days', 30)}})
        elif segs == ['preferences']:
            if method == 'GET':
                self._json(200, self.app.members.preferences(uid))
            elif method == 'POST':
                self.app.browser.csrf(self)
                self._json(200, self.app.members.save_preferences(uid, self._read_body()))
            else:
                raise ApiError(405, 'method-not-allowed')
        elif segs == ['storage']:
            self._need(method, 'GET')
            usage = storage_usage(self.app.data)
            used = usage['users'].get(uid, 0) + usage['reserved'].get(uid, 0)
            self._json(200, {'used_bytes': used, 'limit_bytes': self.app.cfg.get('user_storage_bytes', 4 * 1024**3),
                             'recordings': usage['jobs'].get(uid, 0), 'recording_limit': self.app.cfg.get('max_saved_jobs', 200),
                             'last_cleanup_at': (gc.read_json(self.app.data / 'retention-last.json', {}) or {}).get('finished_at')})
        elif segs == ['members']:
            actor = self.app.members.get(uid)
            if not actor or not actor.get('active') or not actor.get('admin'):
                raise ApiError(403, 'admin-required')
            if method == 'GET':
                self._json(200, self.app.members.listing())
            elif method == 'POST':
                self.app.browser.csrf(self)
                self._json(200, self.app.members.save_member(actor, self._read_body()))
            else:
                raise ApiError(405, 'method-not-allowed')
        elif segs == ['jobs']:
            self._need(method, 'GET')
            self._json(200, {'jobs': self._list_jobs(uid)})
        elif n == 2 and segs[0] == 'jobs':
            if method == 'GET':
                jdir, meta = self._job(uid, segs[1])
                self._json(200, self._detail(jdir, meta))
            elif method == 'DELETE':
                self._delete(uid, segs[1])
            else:
                raise ApiError(405, 'method-not-allowed')
        elif n == 3 and segs[0] == 'jobs' and segs[2] == 'notes':
            self._need(method, 'POST')
            self._post_notes(uid, segs[1])
        elif n == 3 and segs[0] == 'jobs' and segs[2] == 'speakers':
            self._need(method, 'POST')
            self._post_speakers(uid, segs[1])
        elif n == 3 and segs[0] == 'jobs' and segs[2] == 'export':
            self._need(method, 'GET')
            fmt = (query.get('format') or [''])[0]
            jdir, meta = self._job(uid, segs[1])
            self._send_export(jdir, meta, fmt)
        elif n == 3 and segs[0] == 'jobs' and segs[2] == 'export-link':
            self._need(method, 'POST')
            body = self._read_body()
            fmt = body.get('format')
            if fmt not in EXPORT_FORMATS:
                raise ApiError(400, 'bad-format')
            jdir, meta = self._job(uid, segs[1])
            if meta.get('status') != 'done':
                raise ApiError(409, 'not-ready')
            tok = make_dl_token(self.app.token, uid, meta['job_id'], fmt, int(time.time()) + DL_TTL)
            base = self.app.public_url
            if base and not base.endswith('/'):
                base += '/'
            self._json(200, {'url': f'{base}dl/{tok}', 'file_name': self._export_name(meta, fmt)})
        else:
            raise ApiError(404, 'not-found')

    @staticmethod
    def _need(method: str, want: str) -> None:
        if method != want:
            raise ApiError(405, 'method-not-allowed')

    # ---- API bodies
    def _list_jobs(self, uid: str) -> list[dict]:
        out = []
        for p in gc.user_jobs(self.app.data, uid)[:200]:
            meta = _safe_read_json(p / 'meta.json', None)
            if not isinstance(meta, dict):
                continue
            out.append({
                'job_id': meta.get('job_id', p.name), 'name': (meta.get('source') or {}).get('name'),
                'status': meta.get('status'), 'created_at': meta.get('created_at'), 'finished_at': meta.get('finished_at'),
                'duration_s': meta.get('duration_s'), 'speakers': meta.get('speakers'), 'eta_minutes': meta.get('eta_minutes'),
                'error': meta.get('error'), 'notes_count': len(meta.get('notes') or []),
                'analyzing_notes': bool(meta.get('analyzing_notes')),
                'expires_at': expiry(meta, self.app.cfg.get('result_retention_days', 30)),
            })
        return out

    def _speaker_names(self, jdir: Path) -> dict:
        return read_speaker_names(jdir)

    def _utterances(self, jdir: Path) -> list:
        return read_utterances(jdir)

    def _detail(self, jdir: Path, meta: dict) -> dict:
        out = {k: v for k, v in meta.items() if k not in ('chat_id', 'user')}
        names = self._speaker_names(jdir)
        utts = []
        for u in self._utterances(jdir):
            u = dict(u)
            sp = u.get('speaker')
            u['display'] = names.get(sp, sp) if isinstance(sp, str) else sp
            utts.append(u)
        out['utterances'] = utts
        out['speaker_names'] = names
        out['name'] = (meta.get('source') or {}).get('name')
        out['expires_at'] = expiry(meta, self.app.cfg.get('result_retention_days', 30))
        out['warnings'] = list(meta.get('warnings') or [])
        out['analyzing_notes'] = bool(meta.get('analyzing_notes')) or any(
            p.name.endswith('.analyze.json') for p in gc.queued_for(self.app.data, jdir.name))
        # Code of the last failed re-analysis (engine), cleared when a new request is queued (here).
        err = meta.get('notes_error')
        out['notes_error'] = err if isinstance(err, str) and err and not out['analyzing_notes'] else None
        notes = []
        for entry in meta.get('notes') or []:
            if isinstance(entry, dict):
                notes.append({**entry, 'markdown': App._read_note(jdir, entry)})
        out['notes'] = notes
        return out

    def _post_notes(self, uid: str, job_id: str) -> None:
        body = self._read_body()
        if not self.app.notes:
            raise ApiError(409, 'notes-disabled')
        style = body.get('style', 'auto')
        ask = body.get('ask')
        if style not in gc.STYLES:
            raise ApiError(400, 'bad-style')
        if ask is not None:
            if not isinstance(ask, str) or len(ask) > MAX_ASK:
                raise ApiError(400, 'bad-ask')
            ask = ask.strip() or None
        jdir, _ = self._job(uid, job_id)
        with gc.job_lock(jdir):  # serialises double-clicks: the second sees the queued request
            meta = _safe_read_json(jdir / 'meta.json', None)
            if not isinstance(meta, dict):
                raise ApiError(404, 'not-found')
            if meta.get('status') != 'done':
                raise ApiError(409, 'not-ready')
            if meta.get('analyzing_notes') or gc.queued_for(self.app.data, job_id):
                raise ApiError(409, 'busy')
            if meta.get('notes_error'):
                meta['notes_error'] = None  # job_lock is held: write directly, update_meta would deadlock
                gc.atomic_write_json(jdir / 'meta.json', meta)
            gc.enqueue(self.app.data, uid, job_id, 'analyze', style=style, ask=ask)
        log('notes-requested', uid=uid, job=job_id, style=style)
        self._json(202, {'ok': True, 'status': 'queued'})

    def _post_speakers(self, uid: str, job_id: str) -> None:
        body = self._read_body()
        names = body.get('names')
        if not isinstance(names, dict) or not names or len(names) > 100:
            raise ApiError(400, 'bad-names')
        jdir, _ = self._job(uid, job_id)
        labels = {u.get('speaker') for u in self._utterances(jdir) if isinstance(u.get('speaker'), str)}
        clean: dict[str, str] = {}
        for k, v in names.items():
            if not isinstance(k, str) or k not in labels:
                raise ApiError(400, 'unknown-speaker')
            if v is None:
                v = ''
            if not isinstance(v, str):
                raise ApiError(400, 'bad-name')
            v = v.strip()
            if len(v) > MAX_SPEAKER_NAME or any(unicodedata.category(c) in ('Cc', 'Cs', 'Zl', 'Zp') for c in v):
                raise ApiError(400, 'bad-name')
            clean[k] = v
        with gc.job_lock(jdir):
            cur = self._speaker_names(jdir)
            for k, v in clean.items():
                if v:
                    cur[k] = v
                else:
                    cur.pop(k, None)  # empty name resets to the raw label
            gc.atomic_write_json(jdir / 'speakers.json', cur)
        self.app.members.remember_speakers(uid, clean.values())
        self._json(200, {'speaker_names': cur})

    def _delete(self, uid: str, job_id: str) -> None:
        jdir, _ = self._job(uid, job_id)
        trash = jdir.with_name(f'.del-{job_id}-{secrets.token_hex(3)}')
        with gc.job_lock(jdir):
            meta = _safe_read_json(jdir / 'meta.json', {})
            if gc.queued_for(self.app.data, job_id) or (isinstance(meta, dict) and meta.get('analyzing_notes')):
                raise ApiError(409, 'busy')
            os.rename(jdir, trash)  # atomic: the job vanishes for the engine and the listing at once
        shutil.rmtree(trash, ignore_errors=True)
        for p in (self.app.data / 'outbox').glob(f'*-{job_id}.*.json'):
            try:
                p.unlink()
            except FileNotFoundError:
                pass
        log('job-deleted', uid=uid, job=job_id)
        self._json(200, {'ok': True})

    # ---- exports
    @staticmethod
    def _export_name(meta: dict, fmt: str) -> str:
        stem = Path(gc.safe_name((meta.get('source') or {}).get('name'), 'glaud')).stem or 'glaud'
        return f'{stem}.{EXPORT_FORMATS[fmt][1]}'

    def _build_export(self, jdir: Path, fmt: str) -> bytes:
        try:
            mod = importlib.import_module('glaud_export')
            if fmt == 'md':
                return mod.build_markdown(jdir).encode('utf-8')
            if fmt == 'txt':
                return mod.build_text(jdir).encode('utf-8')
            return bytes(mod.build_docx(jdir))
        except Exception as e:  # noqa: BLE001
            log('export-failed', fmt=fmt, err=type(e).__name__)
            raise ApiError(500, 'export-failed') from None

    def _send_export(self, jdir: Path, meta: dict, fmt: str) -> None:
        if fmt not in EXPORT_FORMATS:
            raise ApiError(400, 'bad-format')
        if meta.get('status') != 'done':
            raise ApiError(409, 'not-ready')
        data = self._build_export(jdir, fmt)
        fname = self._export_name(meta, fmt)
        ascii_name = re.sub(r'[^A-Za-z0-9._\- ]', '_', fname) or f'glaud.{EXPORT_FORMATS[fmt][1]}'
        self._send(200, data, EXPORT_FORMATS[fmt][0], {
            'Content-Disposition': f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(fname)}"})

    def _download(self, token: str) -> None:
        status, obj = verify_dl_token(self.app.token, token)
        if status == 'expired':
            raise ApiError(410, 'expired')
        if obj is None:
            raise ApiError(403, 'invalid-token')
        jdir, meta = self._job(obj['u'], obj['j'])
        if self.app.cfg.get('invite_only'):
            member = self.app.members.get(obj['u'])
            if not member or not member.get('active'):
                raise ApiError(403, 'not-allowed')
        self._send_export(jdir, meta, obj['f'])


# ---------------------------------------------------------------- main

def main() -> int:
    cfg = gc.load_config()
    if not cfg['bot_token']:
        print('GLAUD_BOT_TOKEN is not set', file=sys.stderr)
        return 2
    app = App(cfg)
    signal.signal(signal.SIGTERM, lambda *_: app.stop.set())
    signal.signal(signal.SIGINT, lambda *_: app.stop.set())
    return app.run()


if __name__ == '__main__':
    sys.exit(main())
