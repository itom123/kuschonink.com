// npm test: Notes, published from Obsidian (worker/notes.ts).
import { API_PREFIX, describe, fill, handleNotes, headingSlug, MARK, obsidianMath, render, SLUG, type NoteObject, type NotesBucket, type NotesDeps, type StoredNote } from './notes.ts';

let fails = 0;
const check = (name: string, ok: boolean, got?: unknown) => {
  if (!ok) {
    fails++;
    console.error(`FAIL ${name}`, got === undefined ? '' : JSON.stringify(got));
  }
};

/** An R2 bucket in memory. */
function memoryBucket() {
  const store = new Map<string, { bytes: Uint8Array; type?: string }>();
  const obj = (v: { bytes: Uint8Array; type?: string }): NoteObject => ({
    body: new Response(v.bytes).body,
    size: v.bytes.length,
    httpMetadata: { contentType: v.type },
    text: async () => new TextDecoder().decode(v.bytes),
  });
  const bucket: NotesBucket = {
    get: async (k, o) => {
      const v = store.get(k);
      if (!v) return null;
      return o?.range ? obj({ bytes: v.bytes.slice(o.range.offset, o.range.offset + o.range.length), type: v.type }) : obj(v);
    },
    head: async (k) => (store.has(k) ? { size: store.get(k)!.bytes.length } : null),
    put: async (k, v, o) => {
      store.set(k, { bytes: typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(v), type: o?.httpMetadata?.contentType });
    },
    delete: async (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
    },
    list: async ({ prefix }) => ({ objects: [...store.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, size: store.get(key)!.bytes.length })), truncated: false }),
  };
  return { bucket, store };
}

const TOKEN = 'k'.repeat(40);
const SHELL =
  '<!doctype html><html><head><title>__KUS_NOTE_TITLE__ — Xiangyin Gu</title><meta name="description" content="__KUS_NOTE_DESCRIPTION__">' +
  '<meta name="robots" content="noindex, nofollow, noarchive"><link rel="canonical" href="https://kuschonink.com/n/__KUS_NOTE_SLUG__"></head>' +
  '<body><section data-window data-app="notes" data-url="/n/__KUS_NOTE_SLUG__"><span>__KUS_NOTE_TITLE__ - WordPad</span>' +
  '<span>Updated __KUS_NOTE_DATE__</span><span>更新于 __KUS_NOTE_DATE_ZH__</span><article><div data-note-body>__KUS_NOTE_BODY__</div></article></section></body></html>';
let now = Date.UTC(2026, 11, 2, 12, 0);
const logs: unknown[][] = [];
let allowed = true;
function deps(bucket: NotesBucket | null, token: string | undefined = TOKEN): NotesDeps {
  return {
    bucket,
    token: () => token,
    assets: async (r) => {
      const p = new URL(r.url).pathname;
      if (p === '/n/shell') return new Response(SHELL, { headers: { 'content-type': 'text/html' } });
      if (p === '/404') return new Response('<p>Not found page</p>', { headers: { 'content-type': 'text/html' } });
      return new Response('no', { status: 404 });
    },
    allow: async () => allowed,
    visitor: (ip) => `notes:${ip}`,
    now: () => now,
    log: (...a) => logs.push(a),
  };
}
const SITE = 'https://kuschonink.com';
const call = (d: NotesDeps, method: string, path: string, body?: BodyInit, auth: string | null = TOKEN) =>
  handleNotes(new Request(SITE + path, { method, body, headers: { 'cf-connecting-ip': '203.0.113.9', ...(auth ? { authorization: `Bearer ${auth}` } : {}) } }), d);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

// A private published tool uses a separate storage key, reader session and publishing path.
{
  const { bucket, store } = memoryBucket();
  const d = deps(bucket);
  const page = '/n/reference-naming', pub = API_PREFIX + '/reference-naming';
  let owner = false, extracts = 0;
  d.naming = { isOwner: async () => owner, hasSiteKey: true, extract: async () => { extracts++; return new Response('{}'); } };
  const post = (path: string, fields: object = {}) => call(d, 'PUT', path, JSON.stringify({ title: 'Test tool', markdown: 'private sample', ...fields }));
  check('private tool rejects ordinary publish', (await post(pub)).status === 404);
  check('private tool cannot be listed', (await post(pub + '/owner', { listed: true })).status === 400);
  check('private tool rejects attachments', (await call(d, 'PUT', pub + '/files/image.png', PNG)).status === 404);
  const published = await post(pub + '/owner');
  check('private publish acknowledges access', published.status === 201 && (await published.json()).access === 'administrator');
  check('publisher can verify AG binding without the key', (await (await call(d, 'GET', pub + '/owner')).json()).agConfigured === true);
  check('older Workers cannot read private record', !store.has('notes/reference-naming.json') && store.has('owner-notes/reference-naming.json'));
  for (const verb of ['GET', 'HEAD']) {
    const locked = await call(d, verb, page);
    check('guest sent to admin without note ' + verb, locked.status === 303 && locked.headers.get('location') === '/admin' && !await locked.text() && /no-store/.test(locked.headers.get('cache-control') ?? ''));
  }
  check('guest cannot use model or files', (await call(d, 'POST', page + '/extract')).status === 401 && (await call(d, 'GET', page + '/image.png')).status === 401 && extracts === 0);
  owner = true;
  const open = await call(d, 'GET', page);
  const content = await open.text();
  check('owner sees note and mounted tool', open.status === 200 && content.includes('private sample') && content.includes('data-naming-tool') && content.includes('data-site-key="yes"'));
  check('owner page is private', open.headers.get('cache-control') === 'private, no-store' && open.headers.get('x-robots-tag')?.includes('noindex') === true);
  check('owner extraction through published tool', (await call(d, 'POST', page + '/extract')).status === 200 && extracts === 1);
  check('owner list includes tool', ((await (await call(d, 'GET', API_PREFIX)).json()).notes).some((n: StoredNote) => n.slug === 'reference-naming'));
  check('private tool withdraws', (await call(d, 'DELETE', pub + '/owner')).status === 200 && (await call(d, 'GET', page)).status === 404);
  check('withdrawn tool cannot spend tokens', (await call(d, 'POST', page + '/extract')).status === 404 && extracts === 1);
}

// Slugs.
check('slug: words and hyphens', SLUG.test('research-proposal-k3x9q2m7'));
check('slug: no capitals, dots, double hyphens or ends', !['Abc', 'a.b.c', 'a--b', '-abc', 'abc-', 'ab'].some((s) => SLUG.test(s)));

// The API is shut without a key, a bucket, or the right key.
{
  const { bucket } = memoryBucket();
  check('no key set: off', (await call(deps(bucket, ''), 'GET', API_PREFIX)).status === 503);
  check('short key set: off', (await call(deps(bucket, 'short'), 'GET', API_PREFIX)).status === 503);
  check('no bucket: off', (await call(deps(null), 'GET', API_PREFIX)).status === 503);
  check('no key given: 401', (await call(deps(bucket), 'GET', API_PREFIX, undefined, null)).status === 401);
  const wrong = await call(deps(bucket), 'GET', API_PREFIX, undefined, 'x'.repeat(40));
  check('wrong key: 401, never cached', wrong.status === 401 && /no-store/.test(wrong.headers.get('cache-control') ?? ''));
  allowed = false;
  check('rate limited before the key is looked at', (await call(deps(bucket), 'GET', API_PREFIX)).status === 429);
  allowed = true;
}

// Publish, read, change, withdraw.
{
  const { bucket, store } = memoryBucket();
  const d = deps(bucket);
  const slug = 'proposal-abc12345';
  const up = await call(d, 'PUT', `${API_PREFIX}/${slug}/files/0a1b2c3d4e5f6a7b.png`, PNG);
  check('picture uploaded', up.status === 201, up.status);
  check('picture kept with its type', store.get(`files/${slug}/0a1b2c3d4e5f6a7b.png`)?.type === 'image/png');
  check('SVG refused', (await call(d, 'PUT', `${API_PREFIX}/${slug}/files/aa.svg`, '<svg onload=alert(1)>')).status === 400);
  check('HTML refused', (await call(d, 'PUT', `${API_PREFIX}/${slug}/files/aa.html`, '<b>')).status === 400);
  check('empty file refused', (await call(d, 'PUT', `${API_PREFIX}/${slug}/files/aa.png`, new Uint8Array())).status === 413);

  const missing = await call(d, 'PUT', `${API_PREFIX}/${slug}`, JSON.stringify({ title: 'T', markdown: 'x', files: ['ffffffffffffffff.png'] }));
  check('a note naming a picture not sent: 409 with the list', missing.status === 409 && ((await missing.json()) as { missing: string[] }).missing[0] === 'ffffffffffffffff.png');
  check('bad title refused', (await call(d, 'PUT', `${API_PREFIX}/${slug}`, JSON.stringify({ title: ' ', markdown: 'x' }))).status === 400);
  check('bad JSON refused', (await call(d, 'PUT', `${API_PREFIX}/${slug}`, '{')).status === 400);
  check('the shell is no note', (await call(d, 'PUT', `${API_PREFIX}/shell`, JSON.stringify({ title: 'T', markdown: 'x' }))).status === 400);

  const md = `# Research proposal\n\nHello <script>alert(1)</script> [x](javascript:alert(1)).\n\n![a picture](/n/${slug}/0a1b2c3d4e5f6a7b.png)\n`;
  const put = await call(d, 'PUT', `${API_PREFIX}/${slug}`, JSON.stringify({ title: 'Research proposal', markdown: md, files: ['0a1b2c3d4e5f6a7b.png'] }));
  const made = (await put.json()) as { url: string; published: string; listed: boolean };
  check('first publish: 201 with the address', put.status === 201 && made.url === `${SITE}/n/${slug}`, made);
  check('unlisted unless asked', made.listed === false);

  const pageRes = await call(d, 'GET', `/n/${slug}`, undefined, null);
  const html = await pageRes.text();
  check('page: 200', pageRes.status === 200, pageRes.status);
  check('page: not indexed', pageRes.headers.get('x-robots-tag')?.includes('noindex') === true && html.includes('name="robots"'));
  check('page: address kept from others', pageRes.headers.get('referrer-policy') === 'no-referrer');
  check('page: asked afresh each time', pageRes.headers.get('cache-control') === 'no-cache');
  check('page: title in place', html.includes('<title>Research proposal — Xiangyin Gu</title>') && html.includes('Research proposal - WordPad'));
  check('page: the window knows its address', html.includes(`data-url="/n/${slug}"`) && html.includes(`href="https://kuschonink.com/n/${slug}"`));
  check('page: dates in both languages', html.includes('Updated 2 December 2026') && html.includes('更新于 2026年12月2日'), html);
  check('page: no placeholder left', !html.includes('__KUS_NOTE_'), html);
  check('page: no script from the note', !html.includes('<script>alert') && html.includes('&lt;script&gt;'));
  check('page: no javascript: link', !/href="javascript:/i.test(html));
  check('page: the note’s own heading, not a second one', (html.match(/<h1[\s>]/g) ?? []).length === 1);
  check('page: picture', html.includes(`<img loading="lazy" decoding="async" src="/n/${slug}/0a1b2c3d4e5f6a7b.png" alt="a picture"`), html);
  check('page: description is the first words', html.includes('content="Hello &lt;script&gt;alert(1)&lt;/script&gt; x."'), html);

  const pic = await call(d, 'GET', `/n/${slug}/0a1b2c3d4e5f6a7b.png`, undefined, null);
  check('picture served with its type, sandboxed', pic.status === 200 && pic.headers.get('content-type') === 'image/png' && /sandbox/.test(pic.headers.get('content-security-policy') ?? ''));
  check('unknown picture: 404 page', (await call(d, 'GET', `/n/${slug}/ffffffffffffffff.png`, undefined, null)).status === 404);
  check('unknown note: 404 page', (await call(d, 'GET', '/n/nothing-here', undefined, null)).status === 404);
  const shellRes = await call(d, 'GET', '/n/shell', undefined, null);
  check('the shell is never served', shellRes.status === 404 && !(await shellRes.text()).includes('__KUS_NOTE_'));
  check('/n alone: 404', (await call(d, 'GET', '/n', undefined, null)).status === 404);
  check('page: POST refused', (await call(d, 'POST', `/n/${slug}`, 'x', null)).status === 405);

  // Changed: same address, first date kept, listed, the picture dropped.
  now += 3_600_000;
  const again = await call(d, 'PUT', `${API_PREFIX}/${slug}`, JSON.stringify({ title: 'Research proposal v2', markdown: 'Just text.', listed: true, files: [] }));
  const changed = (await again.json()) as { published: string; updated: string; listed: boolean };
  check('republish: 200, first date kept', again.status === 200 && changed.published === made.published && changed.updated !== made.published, changed);
  check('republish: unused picture removed', !store.has(`files/${slug}/0a1b2c3d4e5f6a7b.png`));
  const listedPage = await call(d, 'GET', `/n/${slug}`, undefined, null);
  const listedHtml = await listedPage.text();
  check('listed: may be indexed', !listedPage.headers.get('x-robots-tag') && !listedHtml.includes('name="robots"'));
  check('listed: a heading from the title', listedHtml.includes('<h1>Research proposal v2</h1>'));

  const list = (await (await call(d, 'GET', API_PREFIX)).json()) as { notes: { slug: string }[] };
  check('list: the owner sees it', list.notes.length === 1 && list.notes[0].slug === slug, list);
  check('list: nobody else does', (await call(d, 'GET', API_PREFIX, undefined, null)).status === 401);

  const del = await call(d, 'DELETE', `${API_PREFIX}/${slug}`);
  check('withdrawn', del.status === 200 && store.size === 0, [...store.keys()]);
  check('withdrawn: page gone at once', (await call(d, 'GET', `/n/${slug}`, undefined, null)).status === 404);
}

// Rendering.
{
  const html = render('> [!warning] Mind the gap\n> Trains are late.\n\n> [!note]\n> Plain.\n\n==bright== and `==code==`\n\n- [x] done\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nNote[^1].\n\n[^1]: Footnote.\n');
  check('callout with a title and the warning icon', html.includes('<blockquote class="callout" data-callout="warning">\n<p class="callout-title">Mind the gap</p><span class="ico ico-warning callout-icon" aria-hidden="true"></span>\n<p>Trains are late.</p>'), html);
  check('callout without a title: the information icon', html.includes('<p class="callout-title">Note</p><span class="ico ico-info callout-icon"'), html);
  check('question callout', render('> [!faq] Why?\n> Because.').includes('ico-question'));
  check('error callout', render('> [!danger]\n> Hot.').includes('ico-error'));
  check('highlight, not in code', html.includes('<mark>bright</mark>') && html.includes('<code>==code==</code>'), html);
  check('task list', /<input type="checkbox" disabled="" checked="" \/>/.test(html) || html.includes('checked'), html);
  check('table', html.includes('<table>') && html.includes('<td>1</td>'));
  check('footnote', html.includes('data-footnotes'));
  check('raw HTML escaped', render('<img src=x onerror=alert(1)>').includes('&lt;img'));
  check('callout title escaped', render('> [!note] <b>x</b>\n> y').includes('&lt;b&gt;x&lt;/b&gt;'));
  check('description trims to 160', describe('word '.repeat(80), 'T').length <= 160);
}

// Obsidian, as far as a page can show it.
{
  const m = render('Euler $e^{i\\pi}+1=0$ here.\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n$$ a^2+b^2 $$\n\nPrice $5 and $10, and `$x$` in code.\n');
  check('TeX commands reach KaTeX', m.includes('<annotation encoding="application/x-tex">e^{i\\pi}+1=0</annotation>') && m.includes('∫'), m);
  check('inline maths: MathML', /<span class="math math-inline"><span class="katex"><math /.test(m), m);
  check('block maths', (m.match(/math-display/g) ?? []).length === 2, m);
  check('one-line $$…$$ is a block', obsidianMath('$$ a+b $$') === '$$\na+b\n$$');
  check('dollar amounts stay text', m.includes('Price $5 and $10'), m);
  check('dollars in code stay code', m.includes('<code>$x$</code>'), m);
  check('a bad formula shows an error, not a crash', render('$\frac{$ ok').length > 0);
  check('dollars in fenced code untouched', obsidianMath('```\n$a and $b\n```') === '```\n$a and $b\n```');

  const t = render('Tagged #project/opera and #2026plan, not #12 or `#code` or [a](https://x.y/#frag).\n');
  check('tags', t.includes('<span class="tag">#project/opera</span>') && t.includes('<span class="tag">#2026plan</span>'), t);
  check('not numbers, code or anchors', !t.includes('>#12<') && t.includes('<code>#code</code>') && t.includes('href="https://x.y/#frag"'), t);

  const h = render('## Aims & Means\n\n## Aims & Means\n\n### 第一幕：车库\n');
  check('heading anchors', h.includes('<h2 id="aims-means">') && h.includes('<h2 id="aims-means-1">'), h);
  check('Chinese heading anchor', h.includes(`<h3 id="${headingSlug('第一幕：车库')}">`) && headingSlug('第一幕：车库') === '第一幕车库', h);

  const s = render('![wide](/n/abc-defgh/a.png "=300") ![box](/n/abc-defgh/b.png "=300x200") ![plain](/n/abc-defgh/c.png)\n');
  check('picture width', s.includes('alt="wide"') && /src="\/n\/abc-defgh\/a.png"[^>]*width="300"/.test(s) && !s.includes('title="=300"'), s);
  check('picture width and height', /width="300" height="200"/.test(s), s);
  check('plain picture', /<img loading="lazy" decoding="async" src="\/n\/abc-defgh\/c.png" alt="plain" \/>/.test(s), s);

  const v = render('![a film](/n/abc-defgh/f.mp4) ![a song](/n/abc-defgh/s.mp3)\n');
  check('video player', v.includes('<video class="note-video" controls preload="metadata" src="/n/abc-defgh/f.mp4" aria-label="a film">'), v);
  check('audio player', v.includes('<audio class="note-audio" controls preload="metadata" src="/n/abc-defgh/s.mp3" aria-label="a song">'), v);

  const f = render('> [!tip]- Hidden at first\n> Inside.\n\n> [!faq]+ Open\n> Yes.\n\n> [!embed] [Other note](https://kuschonink.com/n/other-note-abcdefghjkmn)\n> Embedded text.\n');
  check('folded callout', f.includes('data-callout="tip" data-fold="closed"'), f);
  check('open foldable callout', f.includes('data-callout="faq" data-fold="open"'), f);
  check('embedded note: document icon and a link title', f.includes('data-callout="embed"') && f.includes('ico-document') && f.includes('<p class="callout-title"><a href="https://kuschonink.com/n/other-note-abcdefghjkmn">Other note</a></p>'), f);

  const mm = render('```mermaid\ngraph TD; A-->B\n```\n');
  check('mermaid kept as code for the browser', mm.includes('<pre><code class="language-mermaid">graph TD; A--&gt;B\n</code></pre>'), mm);
}

// Films: pieces on request.
{
  const { bucket } = memoryBucket();
  const d = deps(bucket);
  const film = new Uint8Array(1000).map((_, i) => i % 256);
  check('film uploaded', (await call(d, 'PUT', `${API_PREFIX}/film-abcdefgh/files/0123456789abcdef.mp4`, film)).status === 201);
  const get = (range: string) => handleNotes(new Request(`${SITE}/n/film-abcdefgh/0123456789abcdef.mp4`, { headers: { range } }), d);
  const a = await get('bytes=0-99');
  check('range: 206 with its place', a.status === 206 && a.headers.get('content-range') === 'bytes 0-99/1000' && (await a.arrayBuffer()).byteLength === 100, a.status);
  const b = await get('bytes=900-');
  check('range: to the end', b.status === 206 && b.headers.get('content-range') === 'bytes 900-999/1000');
  const c = await get('bytes=-10');
  check('range: the last bytes', c.status === 206 && c.headers.get('content-range') === 'bytes 990-999/1000', c.headers.get('content-range'));
  check('range: beyond the end', (await get('bytes=2000-')).status === 416);
  const whole = await handleNotes(new Request(`${SITE}/n/film-abcdefgh/0123456789abcdef.mp4`), d);
  check('whole file, with ranges offered', whole.status === 200 && whole.headers.get('accept-ranges') === 'bytes' && whole.headers.get('content-type') === 'video/mp4');
}

// A note can't plant placeholders: its body goes in last.
{
  const n: StoredNote = { slug: 'abc-defgh', title: '__KUS_NOTE_SLUG__', markdown: `\`${MARK.title} __KUS_NOTE_DATE__\``, listed: false, published: '2026-12-02T00:00:00Z', updated: '2026-12-02T00:00:00Z', files: [] };
  const html = fill(SHELL, n);
  check('placeholders in a note stay as text', html.includes('<p><code>__KUS_NOTE_TITLE__ __KUS_NOTE_DATE__</code></p>'), html);
}

if (fails) {
  console.error(`notes: ${fails} failed`);
  process.exit(1);
}
console.log('notes: all passed');
