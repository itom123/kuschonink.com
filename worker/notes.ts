// Notes: documents the owner publishes from Obsidian (obsidian-plugin/), read
// at /n/<slug> in a WordPad window, like a Notion page shared to the web.
//
// - The owner's plugin sends each note to /v1/notes/<slug> with the publishing
//   key (NOTES_TOKEN, a secret). The note's Markdown and its pictures go into
//   the private R2 bucket `kuschonink-notes`; nothing is built or committed, so
//   a note is live, changed or withdrawn the moment the plugin says so.
// - A reader's /n/<slug> is the built page /n/shell (src/pages/n/shell.astro)
//   with the note filled in here. The shell itself is never served at its own
//   address. Markdown becomes HTML with micromark, which escapes raw HTML and
//   drops unsafe link protocols, so a note can never run a script on the site.
// - Notes are unlisted unless they say otherwise: only someone with the link
//   finds one (noindex, not in the sitemap, no list of notes anywhere public).
//   A note sent with `listed: true` may be indexed. docs/NOTES.md.
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import { math, mathHtml } from 'micromark-extension-math';
import { NAMING_FORM } from './naming-form.ts';

export const PAGE_PREFIX = '/n';
export const API_PREFIX = '/v1/notes';
export const NAMING_SLUG = 'reference-naming';
/** The built page a note is poured into. */
export const SHELL_PATH = '/n/shell';
/** The publishing key's least length. */
export const MIN_TOKEN = 32;
export const MAX_MARKDOWN = 1024 * 1024;
/** Under the Workers request limit (100 MB), for short films. */
export const MAX_FILE = 95 * 1024 * 1024;
export const MAX_FILES = 200;
const MAX_TITLE = 200;

/** Placeholders in the built shell (src/pages/n/shell.astro). */
export const MARK = {
  title: '__KUS_NOTE_TITLE__',
  slug: '__KUS_NOTE_SLUG__',
  date: '__KUS_NOTE_DATE__',
  dateZh: '__KUS_NOTE_DATE_ZH__',
  description: '__KUS_NOTE_DESCRIPTION__',
  body: '<div data-note-body>__KUS_NOTE_BODY__</div>',
} as const;
const NOINDEX_META = '<meta name="robots" content="noindex, nofollow, noarchive">';

/** A note's address: lower-case letters, digits and single hyphens, 3 to 80 characters. */
export const SLUG = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,79}$/;
/** A file's name: what the plugin names it (a hash and an extension). */
const FILE = /^[a-z0-9][a-z0-9_-]{0,63}\.([a-z0-9]{2,5})$/;
/** What a note may carry, by extension: pictures, PDFs, video and audio. Never SVG or HTML: they could run scripts on the site's address. */
export const FILE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
};

export interface NoteObject {
  body: ReadableStream | null;
  size: number;
  httpMetadata?: { contentType?: string };
  text(): Promise<string>;
}
/** The part of an R2 bucket this file uses. */
export interface NotesBucket {
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<NoteObject | null>;
  head(key: string): Promise<{ size: number } | null>;
  put(key: string, value: ArrayBuffer | string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  delete(keys: string | string[]): Promise<unknown>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: { key: string; size: number }[]; truncated: boolean; cursor?: string }>;
}

export interface NotesDeps {
  naming?: {
    isOwner: (req: Request) => Promise<boolean>;
    hasSiteKey: boolean;
    extract: (req: Request) => Promise<Response>;
  };
  /** The R2 bucket; null when the binding is missing (publishing and reading are then off). */
  bucket: NotesBucket | null;
  /** The publishing key (a secret, 32+ characters); without it the API is off. */
  token: () => string | undefined;
  /** The built site: the shell and the 404 page. */
  assets: (req: Request) => Promise<Response>;
  /** Rate limit for API calls, per visitor. */
  allow: (key: string) => Promise<boolean>;
  visitor: (ip: string | null) => string;
  now: () => number;
  log: (...args: unknown[]) => void;
}

/** What R2 keeps for a note (notes/<slug>.json). */
export interface StoredNote {
  slug: string;
  title: string;
  markdown: string;
  listed: boolean;
  /** ISO times: first published, last changed. */
  published: string;
  updated: string;
  /** Picture names under files/<slug>/. */
  files: string[];
}

export const isNotesPath = (p: string) =>
  p === PAGE_PREFIX || p.startsWith(`${PAGE_PREFIX}/`) || p === API_PREFIX || p.startsWith(`${API_PREFIX}/`);

// Older releases can only read the public-by-link notes/ prefix.
const noteKey = (slug: string) => `${slug === NAMING_SLUG ? 'owner-notes' : 'notes'}/${slug}.json`;
const fileKey = (slug: string, name: string) => `files/${slug}/${name}`;

const ROBOTS = 'noindex, nofollow, noarchive';
const API_HEADERS = { 'cache-control': 'no-store', 'x-robots-tag': ROBOTS, 'x-content-type-options': 'nosniff' };
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...API_HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra } });
const fail = (error: string, status: number, extra: Record<string, string> = {}) => json({ error }, status, extra);

export async function handleNotes(req: Request, deps: NotesDeps): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;
  if (p === API_PREFIX || p.startsWith(`${API_PREFIX}/`)) return api(req, url, deps);
  return page(req, url, deps);
}

// ---------------------------------------------------------------- reading

async function page(req: Request, url: URL, deps: NotesDeps): Promise<Response> {
  const parts = url.pathname.slice(PAGE_PREFIX.length + 1).split('/');
  const slug = parts[0] ?? '';
  const naming = slug === NAMING_SLUG;
  if (naming) {
    const extract = parts.length === 2 && parts[1] === 'extract';
    if (!(await deps.naming?.isOwner(req))) {
      if (parts.length === 1 && (req.method === 'GET' || req.method === 'HEAD')) {
        return new Response(null, { status: 303, headers: { ...API_HEADERS, 'referrer-policy': 'no-referrer', location: '/admin' } });
      }
      return fail('sign-in-required', 401);
    }
    if (extract) {
      if (!deps.bucket || !(await deps.bucket.head(noteKey(slug)))) return fail('not_found', 404);
      return deps.naming!.extract(req);
    }
    // The tool has no downloadable attachments or public asset paths.
    if (parts.length !== 1) return fail('not_found', 404);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', ...API_HEADERS } });
  // /n, /n/shell and anything that isn't a note's address: the site's 404.
  if (!SLUG.test(slug) || slug === 'shell' || parts.length > 2 || !deps.bucket) return notFound(url, deps);
  if (parts.length === 2) return file(req, slug, parts[1], deps);
  const note = await load(deps.bucket, slug);
  if (!note) return notFound(url, deps);
  const shell = await deps.assets(new Request(new URL(SHELL_PATH, url)));
  if (!shell.ok) {
    deps.log('notes: shell missing', shell.status);
    return new Response('Not available right now.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '60' } });
  }
  const form = naming ? NAMING_FORM.replace('__KUS_NAMING_SITE_KEY__', deps.naming?.hasSiteKey ? 'yes' : 'no') : '';
  const html = fill(await shell.text(), naming ? { ...note, listed: false } : note, form);
  return new Response(req.method === 'HEAD' ? null : html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // Always asked afresh, so a change or a withdrawal shows at once.
      'cache-control': naming ? 'private, no-store' : 'no-cache',
      ...(naming ? { vary: 'Cookie' } : {}),
      ...(note.listed && !naming ? {} : { 'x-robots-tag': ROBOTS }),
      'x-content-type-options': 'nosniff',
      // An unlisted address isn't passed on to the sites a note links to.
      'referrer-policy': note.listed && !naming ? 'strict-origin-when-cross-origin' : 'no-referrer',
    },
  });
}

async function file(req: Request, slug: string, name: string, deps: NotesDeps): Promise<Response> {
  const m = FILE.exec(name);
  const type = m && FILE_TYPES[m[1]];
  if (!type) return notFound(new URL(req.url), deps);
  const key = fileKey(slug, name);
  const headers: Record<string, string> = {
    'content-type': type,
    'accept-ranges': 'bytes',
    // Names are content hashes, but a withdrawn note's files should go too: an hour at most.
    'cache-control': 'public, max-age=3600',
    'x-robots-tag': ROBOTS,
    'x-content-type-options': 'nosniff',
    // Opened on its own, a file can't run anything as the site.
    'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    ...(type === 'application/pdf' ? { 'content-disposition': `inline; filename="${name}"` } : {}),
  };
  // A player asks for pieces of a film (one byte range at a time) to start and to seek.
  const asked = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range')?.trim() ?? '');
  if (asked && (asked[1] || asked[2])) {
    const head = await deps.bucket!.head(key);
    if (!head) return notFound(new URL(req.url), deps);
    const size = head.size;
    const start = asked[1] ? Number(asked[1]) : Math.max(0, size - Number(asked[2]));
    let end = asked[1] && asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1;
    if (!asked[1]) end = size - 1;
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } });
    const part = await deps.bucket!.get(key, { range: { offset: start, length: end - start + 1 } });
    if (!part) return notFound(new URL(req.url), deps);
    return new Response(req.method === 'HEAD' ? null : part.body, {
      status: 206,
      headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) },
    });
  }
  const obj = await deps.bucket!.get(key);
  if (!obj) return notFound(new URL(req.url), deps);
  return new Response(req.method === 'HEAD' ? null : obj.body, { headers: { ...headers, 'content-length': String(obj.size) } });
}

async function load(bucket: NotesBucket, slug: string): Promise<StoredNote | null> {
  const obj = await bucket.get(noteKey(slug));
  if (!obj) return null;
  try {
    return JSON.parse(await obj.text()) as StoredNote;
  } catch {
    return null;
  }
}

/** The site's own 404 page, with status 404. */
async function notFound(url: URL, deps: NotesDeps): Promise<Response> {
  const res = await deps.assets(new Request(new URL('/404', url)));
  const body = res.ok || res.status === 404 ? res.body : 'Not found.';
  return new Response(body, { status: 404, headers: { 'content-type': res.headers.get('content-type') ?? 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-robots-tag': ROBOTS } });
}

/** Text safe in both an element and a quoted attribute. */
export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const swap = (s: string, from: string, to: string) => s.split(from).join(to);

/** The built shell with one note in it. */
export function fill(shell: string, note: StoredNote, trustedForm = ''): string {
  const body = render(note.markdown);
  // The page has its own heading unless the note starts with one.
  const head = /^\s*<h1[\s>]/.test(body) ? '' : `<h1>${esc(note.title)}</h1>\n`;
  const when = new Date(note.updated);
  const en = when.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London' });
  const zh = when.toLocaleDateString('zh-CN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London' });
  let html = shell;
  if (note.listed) html = swap(html, NOINDEX_META, '');
  // The body goes in last, so nothing in a note is ever read as a placeholder.
  html = swap(html, MARK.slug, note.slug);
  html = swap(html, MARK.dateZh, esc(zh));
  html = swap(html, MARK.date, esc(en));
  html = swap(html, MARK.description, esc(describe(note.markdown, note.title)));
  html = swap(html, MARK.title, esc(note.title));
  const at = html.indexOf(MARK.body);
  if (at < 0) return html;
  return `${html.slice(0, at)}<div data-note-body>${head}${body}${trustedForm}</div>${html.slice(at + MARK.body.length)}`;
}

/** A line for link previews: the note's first words. */
export function describe(markdown: string, title: string): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, ' ')
    .replace(/\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_`~|=]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const s = text.startsWith(title) ? text.slice(title.length).trim() : text;
  return s.length > 160 ? `${s.slice(0, 157).trimEnd()}…` : s || title;
}

/**
 * Markdown to HTML, read the way Obsidian reads it. GitHub-flavoured (tables,
 * task lists, footnotes, strikethrough, autolinks) plus maths, with no raw
 * HTML and no unsafe link protocols. Then Obsidian's habits on top: callouts
 * (foldable ones too), ==highlights==, #tags, heading anchors for [[Note#Heading]]
 * links, picture sizes (![[x.png|300]]) and video or audio files shown as
 * players. Mermaid diagrams and code colours are drawn in the reader's browser
 * (src/scripts/notes.ts); without JavaScript they stay readable as code.
 * Everything here runs when a note is read, so a change applies at once to
 * every note already published.
 */
export function render(markdown: string): string {
  let html = micromark(obsidianMath(markdown), {
    extensions: [gfm(), math()],
    htmlExtensions: [gfmHtml(), mathHtml({ output: 'mathml', throwOnError: false })],
  });
  html = callouts(html);
  html = outsideCode(html, (t) => tags(t.replace(/==([^=<>\n]+?)==/g, '<mark>$1</mark>')));
  html = headingIds(html);
  return media(html);
}

/**
 * Obsidian's rules for dollars, before micromark sees them: `$x$` is maths
 * only with no space just inside either dollar and no digit straight after
 * the closing one, so "$5 and $10" stays text; `$$…$$` alone on a line is
 * shown as a block. Code (fenced or inline) is left alone.
 */
export function obsidianMath(md: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  let prose: string[] = [];
  const flush = () => {
    if (prose.length) out.push(dollars(prose.join('\n')));
    prose = [];
  };
  for (const line of md.split('\n')) {
    const f = /^(?:\s*>)*\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      out.push(line);
      if (f && f[0] === fence[0] && f.length >= fence.length) fence = null;
    } else if (f) {
      flush();
      fence = f;
      out.push(line);
    } else prose.push(line);
  }
  flush();
  return out.join('\n');
}

function dollars(text: string): string {
  // $$…$$ alone on a line (inside quotes too) becomes a display block.
  let t = text.replace(/^((?:[ \t]*>)*[ \t]*)\$\$(?!\$)(.+?)\$\$[ \t]*$/gm, (_m, pre: string, body: string) => `${pre}$$\n${pre}${body.trim()}\n${pre}$$`);
  // Keep inline code, escaped dollars, $$ and valid $…$ as they are; escape any other $.
  // A pair of dollars never reaches across a backtick: code wins, as in Obsidian.
  t = t.replace(/(`+)[\s\S]*?\1|\\\$|\$\$|\$(?=[^\s$`])(?:\\.|[^$\\\n`])*?[^\s\\$`]\$(?!\d)|\$/g, (m) => (m === '$' ? '\\$' : m));
  return t;
}

/** Obsidian's callout types → the system icon a Windows 98 message box would show. */
const CALLOUT_ICON: Record<string, string> = {
  warning: 'warning', caution: 'warning', attention: 'warning',
  danger: 'error', error: 'error', bug: 'error', failure: 'error', fail: 'error', missing: 'error',
  question: 'question', help: 'question', faq: 'question',
  embed: 'document',
};

/**
 * > [!type] Title → a Windows 98 group box: the title on its etched frame and
 * the system icon beside the text, as in a message box. [!type]- starts
 * folded and [!type]+ open: the reader's browser adds the tree-view +/- box
 * (src/scripts/notes.ts); without JavaScript it stays open. [!embed] is a note
 * embedded in another (the plugin's ![[Note]]). micromark has already escaped
 * the title, or made the link in it.
 */
function callouts(html: string): string {
  return html.replace(/<blockquote>\n<p>\[!([A-Za-z][\w-]{0,30})\]([+-]?)(?:[ \t]+([^\n]*?))?(\n|<\/p>)/g, (_m, type: string, fold: string, title: string | undefined, end: string) => {
    const kind = type.toLowerCase();
    const label = title?.trim() || kind.charAt(0).toUpperCase() + kind.slice(1);
    const icon = CALLOUT_ICON[kind] ?? 'info';
    const folds = fold ? ` data-fold="${fold === '-' ? 'closed' : 'open'}"` : '';
    return `<blockquote class="callout" data-callout="${kind}"${folds}>\n<p class="callout-title">${label}</p><span class="ico ico-${icon} callout-icon" aria-hidden="true"></span>\n${end === '\n' ? '<p>' : ''}`;
  });
}

/** #tag → a tag, as Obsidian shows it (in text only; never in code or addresses). */
function tags(text: string): string {
  return text.replace(/(^|[\s(])#((?:[\p{L}_/-]|\p{N}+[\p{L}_/-])[\p{L}\p{N}_/-]*)/gu, '$1<span class="tag">#$2</span>');
}

/** A heading's anchor, the same way the plugin writes [[Note#Heading]] links. */
export function headingSlug(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

function headingIds(html: string): string {
  const seen = new Map<string, number>();
  return html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_m, n: string, inner: string) => {
    const base = headingSlug(decode(inner.replace(/<[^>]*>/g, ''))) || 'section';
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return `<h${n} id="${count ? `${base}-${count}` : base}">${inner}</h${n}>`;
  });
}

const VIDEO = /\.(mp4|webm)(?:[?#]|$)/i;
const AUDIO = /\.(mp3|m4a|wav|ogg)(?:[?#]|$)/i;
const attrOf = (attrs: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1];

/**
 * Pictures: lazy, and sized when the note says so (the plugin turns
 * ![[x.png|300]] into a title of "=300" or "=300x200"). Video and audio files
 * become players.
 */
function media(html: string): string {
  return html.replace(/<img ([^>]*?)\s*\/?>/g, (_m, attrs: string) => {
    const src = attrOf(attrs, 'src') ?? '';
    const alt = attrOf(attrs, 'alt') ?? '';
    const title = attrOf(attrs, 'title') ?? '';
    const size = /^=(\d{1,4})(?:x(\d{1,4}))?$/.exec(title);
    const dims = size ? ` width="${size[1]}"${size[2] ? ` height="${size[2]}"` : ''}` : '';
    const label = alt ? ` aria-label="${alt}"` : '';
    if (VIDEO.test(src)) return `<video class="note-video" controls preload="metadata" src="${src}"${label}${dims}></video>`;
    if (AUDIO.test(src)) return `<audio class="note-audio" controls preload="metadata" src="${src}"${label}></audio>`;
    const keep = size ? attrs.replace(/\s*\btitle="[^"]*"/, '') : attrs;
    return `<img loading="lazy" decoding="async" ${keep}${dims} />`;
  });
}

/** Apply `fn` to text only: never inside tags, <code>, <pre> or maths. */
function outsideCode(html: string, fn: (text: string) => string): string {
  return html
    .split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>|<math[\s\S]*?<\/math>|<[^>]*>)/)
    .map((part, i) => (i % 2 ? part : fn(part)))
    .join('');
}

// ---------------------------------------------------------------- publishing

async function api(req: Request, url: URL, deps: NotesDeps): Promise<Response> {
  if (!(await deps.allow(deps.visitor(req.headers.get('cf-connecting-ip'))))) return fail('rate_limited', 429, { 'retry-after': '60' });
  const key = deps.token()?.trim() ?? '';
  if (key.length < MIN_TOKEN || !deps.bucket) return fail('publishing_off', 503);
  const given = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '')?.[1]?.trim() ?? '';
  if (!(await sameSecret(given, key))) {
    deps.log('notes: wrong key');
    return fail('unauthorised', 401, { 'www-authenticate': 'Bearer' });
  }
  const bucket = deps.bucket;
  const rest = url.pathname.slice(API_PREFIX.length).split('/').filter(Boolean);
  const [slug, sub, name] = rest;

  if (!slug) {
    if (req.method !== 'GET') return fail('method_not_allowed', 405, { allow: 'GET' });
    return json({ notes: await listNotes(bucket, url.origin) });
  }
  if (!SLUG.test(slug) || slug === 'shell') return fail('bad_slug', 400);
  // A private publish must fail closed against an older Worker, which rejects /owner.
  const naming = slug === NAMING_SLUG;
  if (naming && !(sub === 'owner' && rest.length === 2)) return fail('private_route_required', 404);

  if (sub === 'files' && name && rest.length === 3) {
    if (req.method !== 'PUT') return fail('method_not_allowed', 405, { allow: 'PUT' });
    const m = FILE.exec(name);
    const type = m && FILE_TYPES[m[1]];
    if (!type) return fail('bad_file', 400);
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE) return fail('file_size', 413);
    await bucket.put(fileKey(slug, name), bytes, { httpMetadata: { contentType: type } });
    return json({ ok: true, name, size: bytes.byteLength }, 201);
  }
  if (!naming && rest.length !== 1) return fail('not_found', 404);

  if (req.method === 'GET') {
    const note = await load(bucket, slug);
    if (!note) return fail('not_found', 404);
    return json({ ...summary(note, url.origin), ...(naming ? { agConfigured: deps.naming?.hasSiteKey === true } : {}) });
  }
  if (req.method === 'DELETE') {
    const gone = await removeNote(bucket, slug);
    return json({ ok: true, removed: gone });
  }
  if (req.method !== 'PUT') return fail('method_not_allowed', 405, { allow: 'GET, PUT, DELETE' });

  let input: { title?: unknown; markdown?: unknown; listed?: unknown; files?: unknown };
  try {
    const text = await req.text();
    if (text.length > MAX_MARKDOWN + 64 * 1024) return fail('too_large', 413);
    input = JSON.parse(text);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('bad_json', 400);
  } catch {
    return fail('bad_json', 400);
  }
  const title = typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : '';
  const markdown = typeof input.markdown === 'string' ? input.markdown : null;
  const files = Array.isArray(input.files) ? input.files : [];
  if (naming && (files.length || input.listed === true)) return fail('private_text_only', 400);
  if (!title || title.length > MAX_TITLE) return fail('bad_title', 400);
  if (markdown == null || markdown.length > MAX_MARKDOWN) return fail('bad_markdown', 400);
  if (files.length > MAX_FILES || !files.every((f): f is string => typeof f === 'string' && FILE.test(f) && !!FILE_TYPES[FILE.exec(f)![1]])) return fail('bad_files', 400);
  const wanted = [...new Set(files)];
  const missing: string[] = [];
  for (const f of wanted) if (!(await bucket.head(fileKey(slug, f)))) missing.push(f);
  if (missing.length) return json({ error: 'missing_files', missing }, 409);

  const before = await load(bucket, slug);
  const now = new Date(deps.now()).toISOString();
  const note: StoredNote = { slug, title, markdown, listed: input.listed === true, published: before?.published ?? now, updated: now, files: wanted };
  await bucket.put(noteKey(slug), JSON.stringify(note), { httpMetadata: { contentType: 'application/json' } });
  if (naming) return json(summary(note, url.origin), before ? 200 : 201);
  // Pictures the note no longer uses go.
  const keep = new Set(wanted.map((f) => fileKey(slug, f)));
  const stale = (await keys(bucket, `files/${slug}/`)).filter((k) => !keep.has(k));
  if (stale.length) await bucket.delete(stale);
  return json(summary(note, url.origin), before ? 200 : 201);
}

const summary = (n: StoredNote, origin: string) => ({
  slug: n.slug,
  url: `${origin}${PAGE_PREFIX}/${n.slug}`,
  title: n.title,
  listed: n.listed,
  ...(n.slug === NAMING_SLUG ? { access: 'administrator' } : {}),
  published: n.published,
  updated: n.updated,
  files: n.files,
});

async function keys(bucket: NotesBucket, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    out.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

async function listNotes(bucket: NotesBucket, origin: string) {
  const out = [];
  for (const k of await keys(bucket, 'notes/')) {
    if (k === `notes/${NAMING_SLUG}.json`) continue;
    const n = await load(bucket, k.slice('notes/'.length, -'.json'.length));
    if (n) out.push(summary(n, origin));
  }
  const privateNote = await load(bucket, NAMING_SLUG);
  if (privateNote) out.push(summary(privateNote, origin));
  return out.sort((a, b) => (a.updated < b.updated ? 1 : -1));
}

async function removeNote(bucket: NotesBucket, slug: string): Promise<number> {
  const all = [noteKey(slug), ...(slug === NAMING_SLUG ? [] : await keys(bucket, `files/${slug}/`))];
  const there = (await bucket.head(noteKey(slug))) ? all : all.slice(1);
  if (there.length) await bucket.delete(there);
  return there.length;
}

/** Compare two secrets in constant time (by their SHA-256). */
async function sameSecret(a: string, b: string): Promise<boolean> {
  if (!a) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const u = new Uint8Array(x);
  const v = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}
