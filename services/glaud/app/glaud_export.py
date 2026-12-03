"""Exports for one Glaud app job: Markdown, Word (.docx) and plain text.

    build_markdown(job_dir) -> str
    build_docx(job_dir) -> bytes
    build_text(job_dir) -> str

Speaker renames from speakers.json are applied everywhere (transcript labels, and raw
SPEAKER_nn tokens inside notes). The .docx is a minimal WordprocessingML package written with
the stdlib only. Python 3.12 stdlib only.
"""
from __future__ import annotations

import io
import json
import re
import threading
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

MAX_RESULT_JSON = 128 * 1024 * 1024
MAX_NOTE_BYTES = 2 * 1024 * 1024

LABELS = {
    'zh': {'notes': '笔记', 'transcript': '转写全文', 'duration': '时长', 'language': '语言',
           'speakers': '说话人', 'empty': '（未识别到语音）'},
    'en': {'notes': 'Notes', 'transcript': 'Transcript', 'duration': 'Duration', 'language': 'Language',
           'speakers': 'Speakers', 'empty': '(no speech detected)'},
    'ja': {'notes': 'ノート', 'transcript': '文字起こし全文', 'duration': '長さ', 'language': '言語',
           'speakers': '話者', 'empty': '（音声は検出されませんでした）'},
    'ko': {'notes': '노트', 'transcript': '전사 전문', 'duration': '길이', 'language': '언어',
           'speakers': '화자', 'empty': '(음성이 감지되지 않았습니다)'},
    'fr': {'notes': 'Notes', 'transcript': 'Transcription', 'duration': 'Durée', 'language': 'Langue',
           'speakers': 'Intervenants', 'empty': '(aucune parole détectée)'},
    'es': {'notes': 'Notas', 'transcript': 'Transcripción', 'duration': 'Duración', 'language': 'Idioma',
           'speakers': 'Hablantes', 'empty': '(no se detectó voz)'},
    'de': {'notes': 'Notizen', 'transcript': 'Transkript', 'duration': 'Dauer', 'language': 'Sprache',
           'speakers': 'Sprecher', 'empty': '(keine Sprache erkannt)'},
}


# ---------------------------------------------------------------- job loading

def _read_json(path: Path, default, max_bytes: int):
    try:
        with open(path, 'rb') as f:
            raw = f.read(max_bytes + 1)
    except (FileNotFoundError, NotADirectoryError):
        return default
    if len(raw) > max_bytes:
        raise ValueError('json-too-large')
    return json.loads(raw.decode('utf-8'))


def load_utterances(job_dir) -> list[dict]:
    """result/utterances.json as a clean list of {speaker, start, end, text}."""
    rows = _read_json(Path(job_dir) / 'result' / 'utterances.json', [], MAX_RESULT_JSON)
    out = []
    if not isinstance(rows, list):
        return out
    for row in rows:
        if not isinstance(row, dict):
            continue
        text = row.get('text')
        speaker = row.get('speaker')
        start, end = row.get('start'), row.get('end')
        if not isinstance(text, str) or not isinstance(speaker, str):
            continue
        if not isinstance(start, (int, float)) or isinstance(start, bool):
            start = 0.0
        if not isinstance(end, (int, float)) or isinstance(end, bool):
            end = start
        out.append({'speaker': speaker, 'start': float(start), 'end': float(end), 'text': text.strip()})
    return out


def speaker_names(job_dir) -> dict[str, str]:
    """User renames, {"SPEAKER_01": "张老师"}. Empty or malformed entries are ignored."""
    names = _read_json(Path(job_dir) / 'speakers.json', {}, 1024 * 1024)
    if not isinstance(names, dict):
        return {}
    clean = {}
    for key, value in names.items():
        if isinstance(key, str) and isinstance(value, str):
            value = re.sub(r'[\x00-\x1f\x7f]', ' ', value).strip()[:40]
            if value:
                clean[key] = value
    return clean


def display_name(speaker: str, names: dict[str, str]) -> str:
    return names.get(speaker) or speaker


def stamp(seconds: float, long: bool = False) -> str:
    """mm:ss, or h:mm:ss when the recording is an hour or longer."""
    s = max(0, int(seconds))
    if long or s >= 3600:
        return f'{s // 3600}:{s // 60 % 60:02d}:{s % 60:02d}'
    return f'{s // 60:02d}:{s % 60:02d}'


def transcript_rows(utterances: list[dict], names: dict[str, str]) -> list[tuple[str, str, str]]:
    """(timestamp, speaker display name, text) per utterance."""
    long = bool(utterances) and max(u['end'] for u in utterances) >= 3600
    return [(stamp(u['start'], long), display_name(u['speaker'], names), u['text']) for u in utterances]


def transcript_lines(utterances: list[dict], names: dict[str, str]) -> list[str]:
    return [f'[{t}] {who}: {text}' for t, who, text in transcript_rows(utterances, names)]


def apply_names(text: str, names: dict[str, str]) -> str:
    """Replace raw speaker tokens in free text (notes) with the user's names."""
    if not names:
        return text
    return re.sub(r'\b(SPEAKER_[0-9]{2}|SELF)\b', lambda m: names.get(m.group(1), m.group(1)), text)


def _load(job_dir):
    job_dir = Path(job_dir)
    meta = _read_json(job_dir / 'meta.json', None, 4 * 1024 * 1024)
    if not isinstance(meta, dict):
        raise FileNotFoundError('meta')
    names = speaker_names(job_dir)
    utterances = load_utterances(job_dir)
    notes = []
    for entry in meta.get('notes') or []:
        rel = entry.get('file') if isinstance(entry, dict) else None
        if not isinstance(rel, str) or not re.fullmatch(r'notes/[a-z]+-[0-9]+\.md', rel):
            continue
        try:
            with open(job_dir / rel, 'rb') as f:
                raw = f.read(MAX_NOTE_BYTES)
        except (FileNotFoundError, NotADirectoryError):
            continue
        notes.append((entry, apply_names(raw.decode('utf-8', 'replace'), names)))
    return meta, names, utterances, notes


def _title(meta: dict) -> str:
    source = meta.get('source') if isinstance(meta.get('source'), dict) else {}
    name = source.get('name') if isinstance(source.get('name'), str) else ''
    name = re.sub(r'[\x00-\x1f\x7f]', ' ', name).strip()
    return name or str(meta.get('job_id') or 'Glaud')


def _labels(meta: dict) -> dict:
    lang = meta.get('lang')
    return LABELS[lang if lang in LABELS else 'zh']


def _meta_line(meta: dict, utterances: list[dict], names: dict[str, str]) -> str:
    lab = _labels(meta)
    parts = []
    created = meta.get('created_at')
    if isinstance(created, str) and len(created) >= 10:
        parts.append(created[:10])
    duration = meta.get('duration_s')
    if isinstance(duration, (int, float)) and duration > 0:
        parts.append(f"{lab['duration']} {stamp(duration, long=True)}")
    if isinstance(meta.get('language'), str) and meta['language']:
        parts.append(f"{lab['language']} {meta['language']}")
    who = []
    for u in utterances:
        label = display_name(u['speaker'], names)
        if label not in who:
            who.append(label)
    if who:
        parts.append(f"{lab['speakers']} {len(who)}: " + ', '.join(who[:12]) + ('…' if len(who) > 12 else ''))
    return ' · '.join(parts)


def _demote(markdown: str) -> str:
    """Shift note headings one level down so they sit under the export's own title."""
    out, fenced = [], False
    for line in markdown.splitlines():
        if line.lstrip().startswith('```'):
            fenced = not fenced
        m = None if fenced else re.match(r'(#{1,5})(\s+\S.*)$', line)
        out.append('#' + line if m else line)
    return '\n'.join(out)


# ---------------------------------------------------------------- Markdown / text

def build_markdown(job_dir) -> str:
    meta, names, utterances, notes = _load(job_dir)
    lab = _labels(meta)
    out = [f'# {_title(meta)}', '']
    line = _meta_line(meta, utterances, names)
    if line:
        out += [f'*{line}*', '']
    for _entry, markdown in notes:
        out += [_demote(markdown.strip()), '']
    out += [f"## {lab['transcript']}", '']
    rows = transcript_rows(utterances, names)
    if not rows:
        out += [lab['empty'], '']
    for t, who, text in rows:
        out += [f'**[{t}] {who}:** {text}', '']
    return '\n'.join(out).rstrip('\n') + '\n'


def build_text(job_dir) -> str:
    """Plain transcript with speaker names: a header, then `[mm:ss] Speaker: text` lines."""
    meta, names, utterances, _notes = _load(job_dir)
    out = [_title(meta)]
    line = _meta_line(meta, utterances, names)
    if line:
        out.append(line)
    out.append('')
    lines = transcript_lines(utterances, names)
    out += lines if lines else [_labels(meta)['empty']]
    return '\n'.join(out) + '\n'


# ---------------------------------------------------------------- Markdown -> blocks

_INLINE = re.compile(r'(\*\*[^*\n]+?\*\*|(?<![*\w])\*[^*\s][^*\n]*?\*(?![*\w])|`[^`\n]+`)')
_LINK = re.compile(r'!?\[([^\]\n]*)\]\(([^)\s]+)[^)]*\)')


def parse_inline(text: str) -> list[tuple[str, bool, bool, bool]]:
    """(text, bold, italic, code) runs. Links become their text; underscores are left alone."""
    text = _LINK.sub(lambda m: m.group(1) or m.group(2), text)
    runs = []
    for part in _INLINE.split(text):
        if not part:
            continue
        if part.startswith('**') and part.endswith('**') and len(part) > 4:
            runs.append((part[2:-2], True, False, False))
        elif part.startswith('`') and part.endswith('`') and len(part) > 2:
            runs.append((part[1:-1], False, False, True))
        elif part.startswith('*') and part.endswith('*') and len(part) > 2 and _INLINE.fullmatch(part):
            runs.append((part[1:-1], False, True, False))
        else:
            runs.append((part, False, False, False))
    return runs


def _cells(line: str) -> list[str]:
    line = line.strip()
    if line.startswith('|'):
        line = line[1:]
    if line.endswith('|') and not line.endswith('\\|'):
        line = line[:-1]
    return [c.strip().replace('\\|', '|') for c in re.split(r'(?<!\\)\|', line)]


def parse_markdown(markdown: str) -> list[tuple]:
    """Small Markdown subset: headings, lists, quotes, tables, code fences, paragraphs.

    Blocks: ('h', level, text) ('p', text) ('li', depth, marker, text) ('quote', text)
            ('table', rows) ('code', text) ('hr',)
    """
    blocks: list[tuple] = []
    para: list[str] = []
    lines = markdown.replace('\r\n', '\n').replace('\r', '\n').split('\n')

    def flush():
        if para:
            blocks.append(('p', ' '.join(para)))
            para.clear()

    i = 0
    while i < len(lines):
        raw = lines[i].replace('\t', '    ')
        line = raw.strip()
        if line.startswith('```'):
            flush()
            code = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith('```'):
                code.append(lines[i])
                i += 1
            blocks.append(('code', '\n'.join(code)))
            i += 1
            continue
        if not line:
            flush()
            i += 1
            continue
        m = re.match(r'(#{1,6})\s+(.*?)\s*#*$', line)
        if m:
            flush()
            blocks.append(('h', len(m.group(1)), m.group(2)))
            i += 1
            continue
        if re.fullmatch(r'-{3,}|\*{3,}|_{3,}', line):
            flush()
            blocks.append(('hr',))
            i += 1
            continue
        if line.startswith('|') and i + 1 < len(lines) and re.fullmatch(r'\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?', lines[i + 1].strip() or 'x'):
            flush()
            rows = [_cells(line)]
            i += 2
            while i < len(lines) and lines[i].strip().startswith('|'):
                rows.append(_cells(lines[i]))
                i += 1
            blocks.append(('table', rows))
            continue
        m = re.match(r'(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$', raw)
        if m:
            flush()
            depth = min(len(m.group(1)) // 2, 4)
            marker = m.group(2)
            text = m.group(3)
            box = re.match(r'\[([ xX])\]\s+(.*)$', text)
            if box:
                marker, text = ('☑' if box.group(1) != ' ' else '☐'), box.group(2)
            elif marker in '-*+':
                marker = '•' if depth == 0 else '◦'
            blocks.append(('li', depth, marker, text))
            i += 1
            continue
        if line.startswith('>'):
            flush()
            blocks.append(('quote', line.lstrip('> ').strip()))
            i += 1
            continue
        # A continuation line of a list item stays with that item.
        if raw.startswith('  ') and blocks and blocks[-1][0] == 'li' and not para:
            kind, depth, marker, text = blocks[-1]
            blocks[-1] = (kind, depth, marker, text + ' ' + line)
            i += 1
            continue
        para.append(line)
        i += 1
    flush()
    return blocks


# ---------------------------------------------------------------- docx

EAST_ASIA_FONT = 'Microsoft YaHei'
KOREAN_FONT = 'Malgun Gothic'
JAPANESE_FONT = 'Yu Gothic'
_EA = {'zh': ('zh-CN', EAST_ASIA_FONT), 'ja': ('ja-JP', JAPANESE_FONT), 'ko': ('ko-KR', KOREAN_FONT)}
_LATIN_LANG = {'en': 'en-US', 'fr': 'fr-FR', 'es': 'es-ES', 'de': 'de-DE'}
_ctx = threading.local()  # East Asian font of the document being built (set by build_docx)


def _ea_font() -> str:
    return getattr(_ctx, 'ea_font', EAST_ASIA_FONT)


def docx_langs(meta: dict) -> tuple[str, str, str]:
    """(w:val for Latin text, w:eastAsia tag, East Asian font). The CJK flavour follows the recording's detected
    language when that is zh/yue/ja/ko, else the UI language when that is zh/ja/ko, else zh-CN."""
    ui = meta.get('lang') if meta.get('lang') in LABELS else 'zh'
    det = meta.get('language') if isinstance(meta.get('language'), str) else ''
    det = {'yue': 'zh'}.get(det.lower(), det.lower())
    ea = det if det in _EA else (ui if ui in _EA else 'zh')
    return _LATIN_LANG.get(ui, 'en-US'), _EA[ea][0], _EA[ea][1]
_XML_BAD = re.compile('[^\x09\x0a\x0d\x20-퟿-�\U00010000-\U0010ffff]')
_HANGUL = re.compile('([ᄀ-ᇿ㄰-㆏ꥠ-꥿가-힯ힰ-퟿]+)')
_WIDE = re.compile('[⺀-鿿豈-﫿︰-﹏＀-￯\U00020000-\U0003ffff]')

_NS = ('xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"')


def _x(text: str) -> str:
    return escape(_XML_BAD.sub('', text), {'"': '&quot;'})


def _run(text: str, bold=False, italic=False, code=False, color: str | None = None, size: int | None = None) -> str:
    """One or more <w:r>. Hangul gets a Korean East-Asian font; other CJK the default one."""
    out = []
    for i, piece in enumerate(_HANGUL.split(_XML_BAD.sub('', text))):
        if not piece:
            continue
        props = ''
        if code:
            props += f'<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="{_ea_font()}"/>'
        elif i % 2 == 1:
            props += f'<w:rFonts w:eastAsia="{KOREAN_FONT}" w:hint="eastAsia"/>'
        elif _WIDE.search(piece):
            props += f'<w:rFonts w:eastAsia="{_ea_font()}" w:hint="eastAsia"/>'
        if bold:
            props += '<w:b/><w:bCs/>'
        if italic:
            props += '<w:i/><w:iCs/>'
        if color:
            props += f'<w:color w:val="{color}"/>'
        if size:
            props += f'<w:sz w:val="{size}"/><w:szCs w:val="{size}"/>'
        if i % 2 == 1:
            props += '<w:lang w:eastAsia="ko-KR"/>'
        out.append(f'<w:r>{"<w:rPr>" + props + "</w:rPr>" if props else ""}'
                   f'<w:t xml:space="preserve">{_x(piece)}</w:t></w:r>')
    return ''.join(out)


def _runs(text: str, **kw) -> str:
    return ''.join(_run(t, bold=b or kw.get('bold', False), italic=i or kw.get('italic', False), code=c,
                        color=kw.get('color'), size=kw.get('size')) for t, b, i, c in parse_inline(text))


def _p(content: str, style: str | None = None, indent: int = 0, hanging: int = 0, after: int | None = None) -> str:
    props = ''
    if style:
        props += f'<w:pStyle w:val="{style}"/>'
    if after is not None:
        props += f'<w:spacing w:after="{after}"/>'
    if indent or hanging:
        props += f'<w:ind w:left="{indent}" w:hanging="{hanging}"/>'
    return f'<w:p>{"<w:pPr>" + props + "</w:pPr>" if props else ""}{content}</w:p>'


def _table(rows: list[list[str]]) -> str:
    cols = max(len(r) for r in rows)
    width = 9000 // max(cols, 1)
    border = ''.join(f'<w:{side} w:val="single" w:sz="4" w:space="0" w:color="999999"/>'
                     for side in ('top', 'left', 'bottom', 'right', 'insideH', 'insideV'))
    out = [f'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>{border}</w:tblBorders></w:tblPr>',
           '<w:tblGrid>' + f'<w:gridCol w:w="{width}"/>' * cols + '</w:tblGrid>']
    for n, row in enumerate(rows):
        out.append('<w:tr>')
        for c in range(cols):
            cell = row[c] if c < len(row) else ''
            out.append(f'<w:tc><w:tcPr><w:tcW w:w="{width}" w:type="dxa"/></w:tcPr>'
                       + _p(_runs(cell, bold=(n == 0)), after=0) + '</w:tc>')
        out.append('</w:tr>')
    out.append('</w:tbl>')
    return ''.join(out) + _p('', after=0)


def _blocks_xml(blocks: list[tuple], shift: int = 0) -> list[str]:
    out = []
    for block in blocks:
        kind = block[0]
        if kind == 'h':
            level = min(max(block[1] + shift, 1), 4)
            out.append(_p(_runs(block[2]), style=f'Heading{level}'))
        elif kind == 'p':
            out.append(_p(_runs(block[1])))
        elif kind == 'li':
            _, depth, marker, text = block
            left = 360 * (depth + 1)
            out.append(_p(_run(marker + '\t') + _runs(text), indent=left, hanging=360, after=60))
        elif kind == 'quote':
            out.append(_p(_runs(block[1], italic=True, color='555555'), indent=360))
        elif kind == 'table':
            out.append(_table(block[1]))
        elif kind == 'code':
            for line in block[1].split('\n'):
                out.append(_p(_run(line, code=True), indent=360, after=0))
            out.append(_p('', after=0))
        elif kind == 'hr':
            out.append(_p(_run('— — —', color='999999')))
    return out


_CONTENT_TYPES = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                  '<Default Extension="xml" ContentType="application/xml"/>'
                  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
                  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
                  '</Types>')
_RELS = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
         '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
         '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
         '</Relationships>')
_DOC_RELS = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
             '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
             '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
             '</Relationships>')


def _styles(lang_val: str = 'en-US', lang_ea: str = 'zh-CN', ea_font: str = EAST_ASIA_FONT) -> str:
    def heading(n, size, before):
        return (f'<w:style w:type="paragraph" w:styleId="Heading{n}"><w:name w:val="heading {n}"/>'
                f'<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>'
                f'<w:pPr><w:keepNext/><w:spacing w:before="{before}" w:after="80"/><w:outlineLvl w:val="{n - 1}"/></w:pPr>'
                f'<w:rPr><w:b/><w:bCs/><w:sz w:val="{size}"/><w:szCs w:val="{size}"/></w:rPr></w:style>')
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:styles {_NS}>'
            '<w:docDefaults><w:rPrDefault><w:rPr>'
            f'<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="{ea_font}" w:cs="Arial"/>'
            f'<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="{lang_val}" w:eastAsia="{lang_ea}" w:bidi="ar-SA"/>'
            '</w:rPr></w:rPrDefault>'
            '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
            '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
            '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>'
            '<w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="120"/></w:pPr>'
            '<w:rPr><w:b/><w:bCs/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr></w:style>'
            + heading(1, 32, 360) + heading(2, 28, 280) + heading(3, 24, 200) + heading(4, 22, 160)
            + '</w:styles>')


def build_docx(job_dir) -> bytes:
    meta, names, utterances, notes = _load(job_dir)
    lab = _labels(meta)
    lang_val, lang_ea, ea_font = docx_langs(meta)
    _ctx.ea_font = ea_font
    body = [_p(_run(_title(meta)), style='Title')]
    line = _meta_line(meta, utterances, names)
    if line:
        body.append(_p(_run(line, color='666666', size=20)))
    for _entry, markdown in notes:
        body += _blocks_xml(parse_markdown(markdown.strip()))
    body.append(_p(_run(lab['transcript']), style='Heading1'))
    rows = transcript_rows(utterances, names)
    if not rows:
        body.append(_p(_run(lab['empty'], color='666666')))
    for t, who, text in rows:
        body.append(_p(_run(f'[{t}] {who}: ', bold=True) + _run(text)))
    document = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                f'<w:document {_NS}><w:body>' + ''.join(body)
                + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
                  '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>'
                  '</w:sectPr></w:body></w:document>')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, data in (('[Content_Types].xml', _CONTENT_TYPES), ('_rels/.rels', _RELS),
                           ('word/document.xml', document), ('word/styles.xml', _styles(lang_val, lang_ea, ea_font)),
                           ('word/_rels/document.xml.rels', _DOC_RELS)):
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o600 << 16
            z.writestr(info, data.encode('utf-8'))
    return buf.getvalue()
