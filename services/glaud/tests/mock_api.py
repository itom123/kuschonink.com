#!/usr/bin/env python3
"""Local preview server for the Glaud Mini App (stdlib only, 127.0.0.1 only).

Serves /glaud/ + /glaud/static/*, and fakes every /glaud/api/* endpoint plus /glaud/dl/<token>.
Auth is ignored, but each API request logs whether X-Telegram-Init-Data was sent.

  python tests/mock_api.py [--port N] [--require-auth] [--deny] [--warn] [--fast]
    --port N         listen port (default 0 = pick a free one)
    --require-auth   answer 401 when the header is missing (test the "open from Telegram" screen)
    --deny           answer 403 (test the not-allowlisted screen)
    --warn           the finished job carries the analysis-unavailable warning
    --fast           running job finishes after ~6 s instead of ~20 s
    --no-notes       transcript-only mode: api/me says notes=false, jobs carry no notes
  Fixtures: "silence.wav" is done with the no-speech warning; "weekly-sync.m4a" carries notes_error
  (a failed re-analysis). A new-notes request whose text contains "fail" also ends in notes_error.
"""
import argparse
import io
import json
import mimetypes
import re
import secrets
import sys
import threading
import time
import zipfile
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

STATIC = Path(__file__).resolve().parent.parent / 'app' / 'static'
LOCK = threading.RLock()
ARGS = None
JOB_RE = re.compile(r'^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$')
STYLES = {'auto', 'summary', 'minutes', 'interview', 'class'}


def iso(dt):
    return dt.strftime('%Y-%m-%dT%H:%M:%SZ')


NOW = datetime.now(timezone.utc)

MINUTES_ZH = """# 产品评审会议纪要

**时间**：本周三下午  **地点**：线上会议  **参会人**：张老师、李明、王芳

## 会议结论

1. 第二季度发布范围确定为 **移动端录音导入** 和 *说话人重命名*。
2. 暂缓“实时转写”，原因是 GPU 成本高于预期。
3. 价格方案下周再定，先收集 `5` 位种子用户的反馈。

## 讨论要点

- 张老师：希望导出的 Word 文档保留说话人名称和时间戳。
- 李明：转写 90 分钟录音大约需要 `1 分钟`，可以接受。
  - 长录音建议分段处理，避免超时。
- 王芳：笔记风格要能选，会议用“纪要”，上课用“课堂笔记”。

## 待办事项

- [ ] 李明：周五前给出导出格式的原型
- 王芳：整理种子用户名单，下周一同步
- 张老师：确认预算上限

> 下次会议：下周三同一时间。

```
status: draft
owner: 李明
```

<script>alert('xss')</script> 这一行应当按普通文字显示，不会执行。
"""

SUMMARY_EN = """## Summary

The team agreed on the **Q2 scope**: mobile recording import and speaker renaming. Real-time transcription is postponed.

### Key points
- Export to Word must keep speaker names and timestamps.
- A 90-minute recording takes about *one minute* to transcribe.

### Action items
1. Li Ming: export prototype by Friday.
2. Wang Fang: seed user list on Monday.
"""

INTERVIEW_EN = """# Customer call: key themes

## Themes
- Onboarding feels **too long** for small teams.
- Wants Telegram-first access, not another app.

## Quotes
> "If it lives in Telegram, my whole team will actually use it."

## Follow-ups
1. Send the pricing sketch.
2. Offer a 30-minute onboarding call.
"""

ZH_UTTS = [
    (2, 'SPEAKER_00', '好，我们开始吧。今天主要讨论第二季度的发布范围。'),
    (9, 'SPEAKER_00', '先请李明同步一下目前的进展。'),
    (15, 'SPEAKER_01', '好的。录音导入已经可以用了，90 分钟的录音大概一分钟就能转写完。'),
    (31, 'SPEAKER_01', '说话人区分也比之前稳定，不过长录音还是建议分段处理。'),
    (47, 'SPEAKER_02', '笔记的风格我觉得要能选。开会用纪要，上课用课堂笔记。'),
    (62, 'SPEAKER_02', '还有，用户希望可以自己改说话人的名字。'),
    (75, 'SPEAKER_00', '对，导出的 Word 文档也要保留说话人名称和时间戳。'),
    (90, 'SPEAKER_01', '这个没问题，我周五前可以给出原型。'),
    (104, 'SPEAKER_00', '实时转写呢？我看 GPU 成本比预期高不少。'),
    (118, 'SPEAKER_01', '是的，按现在的价格不划算，我建议先暂缓。'),
    (131, 'SPEAKER_02', '同意。我们先把种子用户的反馈收集起来。'),
    (146, 'SPEAKER_00', '好，价格方案下周再定。王芳，种子用户名单你来整理吧。'),
    (160, 'SPEAKER_02', '没问题，下周一同步给大家。'),
    (172, 'SPEAKER_00', '那今天就到这里，谢谢大家。'),
]

EN_UTTS = [
    (1, 'SPEAKER_00', 'Thanks for jumping on. How is the onboarding going for your team?'),
    (8, 'SPEAKER_01', 'Honestly it feels too long for a team of five.'),
    (19, 'SPEAKER_00', 'What would make it easier?'),
    (26, 'SPEAKER_01', 'If it lives in Telegram, my whole team will actually use it.'),
    (41, 'SPEAKER_00', 'That is useful. I can send a pricing sketch tomorrow.'),
    (55, 'SPEAKER_01', 'Please do, and maybe a short onboarding call.'),
]


def utts(rows, names):
    out = []
    for i, (start, spk, text) in enumerate(rows):
        nxt = rows[i + 1][0] if i + 1 < len(rows) else start + 8
        out.append({'start': start, 'end': nxt - 0.5, 'speaker': spk, 'display': names.get(spk, spk), 'text': text})
    return out


JOBS = {}
ORDER = []


def make_job(job_id, name, status, age_min, **extra):
    j = {
        'job_id': job_id, 'name': name, 'status': status,
        'created_at': iso(NOW - timedelta(minutes=age_min)), 'finished_at': None,
        'duration_s': None, 'language': None, 'speakers': None, 'eta_minutes': 3, 'error': None,
        'warnings': [], 'analyzing_notes': False, 'notes_error': None, 'notes': [], 'speaker_names': {},
        'source': {'name': name, 'bytes': 12345678, 'kind': 'audio'}, 'ask': None, 'style': 'auto',
        '_utts': [], '_pending': [], '_first_seen': None,
    }
    j.update(extra)
    JOBS[job_id] = j
    ORDER.append(job_id)
    return j


def init_jobs():
    done = make_job('20261117T090500Z-a1b2c3', '产品评审会议.m4a', 'done', 180, duration_s=1894, language='zh', speakers=3,
                    finished_at=iso(NOW - timedelta(minutes=175)), eta_minutes=None, style='minutes')
    done['_utts'] = ZH_UTTS
    done['notes'] = [
        {'file': 'notes/minutes-1.md', 'style': 'minutes', 'ask': None, 'created_at': iso(NOW - timedelta(minutes=175)),
         'model': 'mock', 'summary': 'Q2 范围已确定', 'markdown': MINUTES_ZH},
        {'file': 'notes/summary-2.md', 'style': 'summary', 'ask': 'Please answer in English', 'created_at': iso(NOW - timedelta(minutes=120)),
         'model': 'mock', 'summary': 'Q2 scope agreed', 'markdown': SUMMARY_EN},
    ]
    make_job('20261117T101000Z-d4e5f6', 'customer-call.mp3', 'queued', 0, duration_s=61, eta_minutes=1)
    make_job('20261116T180000Z-0a0b0c', 'broken-upload.mp4', 'failed', 1300, error='decode-failed', eta_minutes=None,
             finished_at=iso(NOW - timedelta(minutes=1298)))
    # A recording without speech: done, with the no-speech warning and nothing to show.
    make_job('20261116T120000Z-5e5e5e', 'silence.wav', 'done', 1500, duration_s=30, speakers=0, eta_minutes=None,
             warnings=['no-speech'], finished_at=iso(NOW - timedelta(minutes=1499)))
    # A finished job whose last re-analysis failed (notes_error); asking again clears it.
    failed = make_job('20261116T150000Z-7f7f7f', 'weekly-sync.m4a', 'done', 1400, duration_s=61, language='en', speakers=2,
                      eta_minutes=None, notes_error='analysis-unavailable', finished_at=iso(NOW - timedelta(minutes=1398)))
    failed['_utts'] = EN_UTTS
    failed['notes'] = [{'file': 'notes/interview-1.md', 'style': 'interview', 'ask': None,
                        'created_at': iso(NOW - timedelta(minutes=1398)), 'model': 'mock', 'summary': 'Customer call',
                        'markdown': INTERVIEW_EN}]
    if ARGS.no_notes:
        for j in JOBS.values():
            j['notes'], j['notes_error'] = [], None
    ORDER.sort(key=lambda i: JOBS[i]['created_at'], reverse=True)


def advance(j):
    """Move the fake running job along; settle finished re-analysis requests."""
    with LOCK:
        now = time.time()
        if j['job_id'] == '20261117T101000Z-d4e5f6' and j['status'] not in ('done', 'failed'):
            if j['_first_seen'] is None:
                return
            total = 6.0 if ARGS.fast else 20.0
            el = now - j['_first_seen']
            frac = el / total
            if frac >= 1:
                j['status'] = 'done'; j['language'] = 'en'; j['speakers'] = 2; j['duration_s'] = 61
                j['finished_at'] = iso(datetime.now(timezone.utc)); j['eta_minutes'] = None
                j['_utts'] = EN_UTTS
                j['notes'] = [{'file': 'notes/interview-1.md', 'style': 'interview', 'ask': None,
                               'created_at': iso(datetime.now(timezone.utc)), 'model': 'mock', 'summary': 'Customer call', 'markdown': INTERVIEW_EN}]
                if ARGS.warn:
                    j['warnings'] = ['analysis-unavailable']
                    j['notes'] = []
                if ARGS.no_notes:
                    j['notes'] = []
            else:
                j['status'] = ['queued', 'decoding', 'transcribing', 'analyzing'][min(3, int(frac * 4))]
        pend = [p for p in j['_pending'] if p['ready'] <= now]
        if pend:
            for p in pend:
                if p['ask'] and 'fail' in p['ask'].lower():     # preview of a failed re-analysis
                    j['notes_error'] = 'analysis-unavailable'
                    j['_pending'].remove(p)
                    continue
                n = len(j['notes']) + 1
                j['notes'].append({'file': 'notes/%s-%d.md' % (p['style'], n), 'style': p['style'], 'ask': p['ask'],
                                   'created_at': iso(datetime.now(timezone.utc)), 'model': 'mock', 'summary': 'new note',
                                   'markdown': '## %s notes #%d\n\nGenerated on request%s.\n\n- First point\n- Second point' % (
                                       p['style'], n, (': ' + p['ask']) if p['ask'] else '')})
                j['_pending'].remove(p)
        j['analyzing_notes'] = bool(j['_pending'])


def list_item(j):
    advance(j)
    keys = ['job_id', 'name', 'status', 'created_at', 'finished_at', 'duration_s', 'speakers', 'eta_minutes', 'error']
    d = {k: j[k] for k in keys}
    d['notes_count'] = len(j['notes'])
    return d


def detail(j):
    advance(j)
    d = {k: v for k, v in j.items() if not k.startswith('_')}
    d['utterances'] = utts(j['_utts'], j['speaker_names'])
    d['notes'] = [dict(n) for n in j['notes']]
    return d


def export_bytes(j, fmt):
    advance(j)
    lines = ['# ' + j['name'], '']
    for n in j['notes']:
        lines += [n['markdown'], '']
    lines += ['## Transcript', '']
    for u in utts(j['_utts'], j['speaker_names']):
        m, s = divmod(int(u['start']), 60)
        lines.append('[%02d:%02d] %s: %s' % (m, s, u['display'], u['text']))
    text = '\n'.join(lines) + '\n'
    if fmt == 'md':
        return text.encode('utf-8'), 'text/markdown; charset=utf-8'
    if fmt == 'txt':
        return text.encode('utf-8'), 'text/plain; charset=utf-8'
    buf = io.BytesIO()
    paras = ''.join('<w:p><w:r><w:t xml:space="preserve">%s</w:t></w:r></w:p>' % (
        ln.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')) for ln in text.split('\n'))
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>%s</w:body></w:document>' % paras)
    return buf.getvalue(), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'


TOKENS = {}


class H(BaseHTTPRequestHandler):
    server_version = 'GlaudMock/1'

    def log_message(self, fmt, *a):
        path = urlparse(self.path).path
        auth = ''
        if path.startswith('/glaud/api/'):
            auth = ' init-data=%s' % ('yes' if self.headers.get('X-Telegram-Init-Data') else 'NO')
        sys.stderr.write('%s %s%s\n' % (self.command, self.path, auth) if False else '%s - %s%s\n' % (self.command, fmt % a, auth))

    # -- helpers
    def send(self, code, body=b'', ctype='application/json', extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def err(self, code, name):
        self.send(code, {'error': name})

    def body_json(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n > 65536:
            return None
        try:
            return json.loads(self.rfile.read(n).decode('utf-8') or '{}')
        except Exception:
            return None

    def auth_ok(self):
        if ARGS.deny:
            self.err(403, 'forbidden'); return False
        if ARGS.require_auth and not self.headers.get('X-Telegram-Init-Data'):
            self.err(401, 'unauthorized'); return False
        return True

    # -- routing
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urlparse(self.path)
        p = u.path
        if p == '/glaud':
            return self.send(302, b'', 'text/plain', {'Location': '/glaud/'})
        if p == '/glaud/':
            return self.static('index.html')
        if p.startswith('/glaud/static/'):
            return self.static(p[len('/glaud/static/'):])
        if p.startswith('/glaud/dl/'):
            return self.download(p[len('/glaud/dl/'):])
        if p.startswith('/glaud/api/'):
            if not self.auth_ok():
                return
            return self.api('GET', p[len('/glaud/api/'):], parse_qs(u.query))
        self.err(404, 'not-found')

    def do_POST(self):
        p = urlparse(self.path).path
        if p.startswith('/glaud/api/') and self.auth_ok():
            return self.api('POST', p[len('/glaud/api/'):], {})
        if not p.startswith('/glaud/api/'):
            self.err(404, 'not-found')

    def do_DELETE(self):
        p = urlparse(self.path).path
        if p.startswith('/glaud/api/') and self.auth_ok():
            return self.api('DELETE', p[len('/glaud/api/'):], {})
        if not p.startswith('/glaud/api/'):
            self.err(404, 'not-found')

    def static(self, name):
        name = Path(name).name  # no traversal; flat directory
        f = STATIC / name
        if not name or not f.is_file():
            return self.err(404, 'not-found')
        ctype = mimetypes.guess_type(name)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript', 'text/javascript'):
            ctype += '; charset=utf-8'
        self.send(200, f.read_bytes(), ctype)

    def download(self, token):
        with LOCK:
            rec = TOKENS.get(token)
        if not rec or rec['exp'] < time.time() or rec['job'] not in JOBS:
            return self.err(404, 'expired')
        j = JOBS[rec['job']]
        data, ctype = export_bytes(j, rec['fmt'])
        cd = 'attachment; filename="export.%s"; filename*=UTF-8\'\'%s' % (rec['fmt'], quote(rec['file_name']))
        self.send(200, data, ctype, {'Content-Disposition': cd})

    def api(self, method, rest, extra):
        parts = [x for x in rest.split('/') if x]
        if parts == ['me'] and method == 'GET':
            return self.send(200, {'lang': 'zh', 'allowed': True, 'notes': not ARGS.no_notes})
        if parts == ['jobs'] and method == 'GET':
            with LOCK:
                for j in JOBS.values():
                    if j['_first_seen'] is None:
                        j['_first_seen'] = time.time()
                return self.send(200, {'jobs': [list_item(JOBS[i]) for i in ORDER]})
        if len(parts) >= 2 and parts[0] == 'jobs':
            jid = parts[1]
            if not JOB_RE.match(jid) or jid not in JOBS:
                return self.err(404, 'not-found')
            j = JOBS[jid]
            sub = parts[2] if len(parts) > 2 else ''
            with LOCK:
                if method == 'GET' and not sub:
                    if j['_first_seen'] is None:
                        j['_first_seen'] = time.time()
                    return self.send(200, detail(j))
                if method == 'DELETE' and not sub:
                    advance(j)
                    if j['status'] in ('decoding', 'transcribing', 'analyzing'):
                        return self.err(409, 'busy')
                    JOBS.pop(jid); ORDER.remove(jid)
                    return self.send(200, {'ok': True})
                if method == 'POST' and sub == 'notes':
                    b = self.body_json()
                    advance(j)
                    if ARGS.no_notes:
                        return self.err(409, 'notes-disabled')
                    if b is None or b.get('style') not in STYLES:
                        return self.err(400, 'bad-request')
                    if j['status'] != 'done' or j['analyzing_notes']:
                        return self.err(409, 'busy')
                    j['_pending'].append({'style': b['style'], 'ask': (b.get('ask') or '')[:600] or None, 'ready': time.time() + 4})
                    j['analyzing_notes'] = True
                    j['notes_error'] = None
                    return self.send(202, {'ok': True})
                if method == 'POST' and sub == 'speakers':
                    b = self.body_json()
                    names = (b or {}).get('names')
                    known = {u[1] for u in j['_utts']}
                    if not isinstance(names, dict) or not names:
                        return self.err(400, 'bad-request')
                    for k, v in names.items():
                        if k not in known or not isinstance(v, str) or not v.strip() or len(v) > 40 or any(ord(c) < 32 for c in v):
                            return self.err(400, 'bad-name')
                    j['speaker_names'].update({k: v.strip() for k, v in names.items()})
                    return self.send(200, {'ok': True, 'speaker_names': j['speaker_names']})
                if method == 'GET' and sub == 'export':
                    fmt = (extra.get('format') or [''])[0]
                    if fmt not in ('md', 'docx', 'txt'):
                        return self.err(400, 'bad-format')
                    data, ctype = export_bytes(j, fmt)
                    return self.send(200, data, ctype, {'Content-Disposition': 'attachment; filename="export.%s"' % fmt})
                if method == 'POST' and sub == 'export-link':
                    b = self.body_json() or {}
                    fmt = b.get('format')
                    if fmt not in ('md', 'docx', 'txt'):
                        return self.err(400, 'bad-format')
                    tok = secrets.token_urlsafe(24)
                    fname = j['name'].rsplit('.', 1)[0] + '.' + fmt
                    TOKENS[tok] = {'job': jid, 'fmt': fmt, 'exp': time.time() + 600, 'file_name': fname}
                    return self.send(200, {'url': 'dl/' + tok, 'file_name': fname})
        self.err(404, 'not-found')


def main():
    global ARGS
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=0)
    ap.add_argument('--require-auth', action='store_true')
    ap.add_argument('--deny', action='store_true')
    ap.add_argument('--warn', action='store_true')
    ap.add_argument('--fast', action='store_true')
    ap.add_argument('--no-notes', action='store_true')
    ARGS = ap.parse_args()
    init_jobs()
    srv = ThreadingHTTPServer(('127.0.0.1', ARGS.port), H)
    print('Glaud mock: http://127.0.0.1:%d/glaud/' % srv.server_address[1], flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
