// npm test: the Obsidian plugin's conversion (obsidian-plugin/kuschonink-publish/main.js).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { prepare, expand, finish, slugBase, newSlug, slugFromUrl, publishingTarget, headingSlug, hashName } = require('./kuschonink-publish/main.js');

let fails = 0;
const check = (name, ok, got) => {
  if (!ok) {
    fails++;
    console.error(`FAIL ${name}`, got === undefined ? '' : JSON.stringify(got));
  }
};

const toolPath = '/v1/notes/reference-naming/owner';
check('private tool always uses protected publishing path', publishingTarget({ 'kuschonink-tool': 'reference-naming' }, 'Tool').path === toolPath);
check('republish existing owner URL', publishingTarget({ kuschonink: 'https://kuschonink.com/n/reference-naming' }, 'Tool').path === toolPath);
check('ordinary note keeps its own path', publishingTarget({ kuschonink: 'https://kuschonink.com/n/plain-note' }, 'Other').path === '/v1/notes/plain-note');
let rejected = false;
try { publishingTarget({ 'kuschonink-tool': 'reference-naming', kuschonink: 'https://kuschonink.com/n/plain-note' }, 'Tool'); } catch { rejected = true; }
check('private marker with public address cannot publish', rejected);

const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]).buffer;
const vault = {
  'pic.png': { type: 'file', key: 'att/pic.png', ext: 'png', basename: 'pic', read: async () => png },
  'Doc.pdf': { type: 'file', key: 'att/Doc.pdf', ext: 'pdf', basename: 'Doc', read: async () => png },
  'clip.mkv': { type: 'file', key: 'clip.mkv', ext: 'mkv', basename: 'clip', read: async () => png },
  'film.mp4': { type: 'file', key: 'film.mp4', ext: 'mp4', basename: 'film', read: async () => png },
  'Published note': { type: 'note', title: 'Published note', url: 'https://kuschonink.com/n/published-note-abcdefghjkmn' },
  'Private note': { type: 'note', title: 'Private note', url: null },
};
const ctx = { resolve: (p) => vault[p] ?? vault[p.replace(/\.md$/, '')] ?? null };

const src = `---
title: Proposal
tags: [x]
---
# Proposal

Intro %%secret thought%% text. ^abc123

%%
a whole private paragraph
%%

<!-- hidden -->
![[pic.png]] ![[pic.png|300]] ![[pic.png|A caption]]
![alt text](pic.png) ![web](https://example.com/a.png)
[[Published note]] and [[Published note|that one]] and [[Private note]] and [[Missing#Part]]
[[Private note#Heading|alias]] and [the pdf](Doc.pdf) and ![[clip.mkv]]

Inline \`[[Published note]] %%kept%%\` code.

\`\`\`js
const x = "[[Published note]]"; // %%kept%%
![[pic.png]]
\`\`\`

> [!note] A callout
> stays as it is
`;
const p = prepare(src, ctx);
const md = finish(p.markdown, 'proposal-abcdefghjkmn', ['aaaaaaaaaaaaaaaa.png', 'bbbbbbbbbbbbbbbb.pdf']);

check('frontmatter gone', !md.includes('tags:') && md.startsWith('# Proposal'), md);
check('comments gone', !md.includes('secret thought') && !md.includes('whole private') && !md.includes('hidden'), md);
check('block id gone', !md.includes('^abc123'), md);
check('one picture, sent once', p.files.length === 2 && p.files[0].ext === 'png' && p.files[1].ext === 'pdf', p.files.map((f) => f.ext));
check('picture embed, sized', md.includes('![pic](/n/proposal-abcdefghjkmn/aaaaaaaaaaaaaaaa.png) ![pic](/n/proposal-abcdefghjkmn/aaaaaaaaaaaaaaaa.png "=300") ![A caption](/n/proposal-abcdefghjkmn/aaaaaaaaaaaaaaaa.png)'), md);
check('markdown picture', md.includes('![alt text](/n/proposal-abcdefghjkmn/aaaaaaaaaaaaaaaa.png)'), md);
check('web picture untouched', md.includes('![web](https://example.com/a.png)'), md);
check('link to a published note', md.includes('[Published note](https://kuschonink.com/n/published-note-abcdefghjkmn) and [that one](https://kuschonink.com/n/published-note-abcdefghjkmn)'), md);
check('unpublished and missing notes: plain text', md.includes('and Private note and Missing > Part'), md);
check('alias kept', md.includes('alias and [the pdf](/n/proposal-abcdefghjkmn/bbbbbbbbbbbbbbbb.pdf)'), md);
check('unsupported file: its name only', md.includes('and clip\n'), md);
check('inline code untouched', md.includes('`[[Published note]] %%kept%%`'), md);
check('fenced code untouched', md.includes('const x = "[[Published note]]"; // %%kept%%\n![[pic.png]]\n```'), md);
check('callout kept', md.includes('> [!note] A callout\n> stays as it is'), md);
check('no tokens left', !md.includes('\u0000'), md);

check('slug words', slugBase('Research Proposal (v2) — Café') === 'research-proposal-v2-cafe', slugBase('Research Proposal (v2) — Café'));
check('Chinese title: random only', /^[a-z2-9]{12}$/.test(newSlug('研究计划书')), newSlug('研究计划书'));
check('slug with words', /^my-note-[a-z2-9]{12}$/.test(newSlug('My note')));
check('slug from url', slugFromUrl('https://kuschonink.com/n/my-note-abcdefghjkmn') === 'my-note-abcdefghjkmn' && slugFromUrl('nope') === null);
const name = await hashName(png, 'jpeg');
check('hash name', /^[0-9a-f]{16}\.jpg$/.test(name), name);
const unclosed = finish(prepare('Text %% never closed\nmore', ctx).markdown, 's', []);
check('unclosed comment hides the rest, as in Obsidian', unclosed.trim() === 'Text', unclosed);

// Obsidian's other habits.
{
  const md2 = finish(
    prepare(
      'See [[#Aims & Means]], [[Published note#Act One]] and [here](#Aims%20%26%20Means).\n\n![[film.mp4]] ![[pic.png|300x200]] ![small|120](pic.png) ![web|80](https://example.com/w.png)\n\nA point^[An inline note with [a link](https://x.y).] and another^[Second.]\n',
      ctx,
    ).markdown,
    'n-abcdefghjkmn',
    ['aaaaaaaaaaaaaaaa.mp4', 'bbbbbbbbbbbbbbbb.png'],
  );
  check('link to a heading here', md2.includes('[Aims & Means](#aims-means)') && md2.includes('[here](#aims-means)'), md2);
  check('link to a heading in a published note', md2.includes('[Published note > Act One](https://kuschonink.com/n/published-note-abcdefghjkmn#act-one)'), md2);
  check('video embed', md2.includes('![film](/n/n-abcdefghjkmn/aaaaaaaaaaaaaaaa.mp4)'), md2);
  check('picture sizes', md2.includes('![pic](/n/n-abcdefghjkmn/bbbbbbbbbbbbbbbb.png "=300x200")') && md2.includes('![small](/n/n-abcdefghjkmn/bbbbbbbbbbbbbbbb.png "=120")') && md2.includes('![web](https://example.com/w.png "=80")'), md2);
  check('inline footnotes', md2.includes('A point[^inline-1] and another[^inline-2]') && md2.includes('[^inline-1]: An inline note with [a link](https://x.y).') && md2.includes('[^inline-2]: Second.'), md2);
  check('heading slug as the site makes it', headingSlug('第一幕：车库 **bold**') === '第一幕车库-bold');
}

// Embedded notes and Dataview, before prepare().
{
  const notesVault = {
    'Act notes': { type: 'note', title: 'Act notes', url: 'https://kuschonink.com/n/act-notes-abcdefghjkmn', key: 'Act notes.md', read: async () => '---\ntags: x\n---\n# Act notes\n\nIntro.\n\n## Act One\nThe garage. ^garage\n\n- a list item ^li\n\n## Act Two\nThe east room.\n\n![[Loop]]\n' },
    Loop: { type: 'note', title: 'Loop', url: null, key: 'Loop.md', read: async () => 'Loop text ![[Act notes#Act Two]]' },
    'pic.png': vault['pic.png'],
  };
  const left = [];
  const c2 = {
    resolve: (p) => notesVault[p] ?? null,
    dataview: async (q) => (q.trim().startsWith('LIST') ? '- [[Act notes]]\n- [[Loop]]' : null),
    leftOut: (what) => left.push(what),
  };
  const whole = await expand('Before ![[Act notes]] after.\n\n`![[Act notes]]` in code.\n', c2);
  check('embed: a box headed by a link to the note', whole.includes('> [!embed] [Act notes](https://kuschonink.com/n/act-notes-abcdefghjkmn)\n> # Act notes'), whole);
  check('embed: its frontmatter goes', !whole.includes('tags: x'), whole);
  check('embed: nested notes too, and no loops', whole.includes('> > [!embed] Loop') && (whole.match(/\[!embed\]/g) ?? []).length <= 6, whole);
  check('embed: not inside code', whole.includes('`![[Act notes]]` in code.'), whole);
  const section = await expand('![[Act notes#Act One]]', c2);
  check('embed a section', section.includes('[!embed] [Act notes > Act One](https://kuschonink.com/n/act-notes-abcdefghjkmn#act-one)') && section.includes('> The garage.') && !section.includes('east room'), section);
  const block = await expand('![[Act notes#^li]]', c2);
  check('embed a block', block.includes('> - a list item') && !block.includes('garage'), block);
  const dv = await expand('```dataview\nLIST FROM #opera\n```\n\n```dataview\nBAD\n```\n\n```dataviewjs\ndv.list([1])\n```\n', c2);
  check('Dataview results in place', dv.startsWith('- [[Act notes]]\n- [[Loop]]'), dv);
  check('Dataview it could not run stays as written', dv.includes('```dataview\nBAD\n```'), dv);
  check('dataviewjs left out, and said so', !dv.includes('dv.list') && left.includes('dataviewjs'), dv);
  // The whole way through: embed → prepare → the site's Markdown.
  const full = prepare(await expand('![[Act notes#Act One]]', c2), { resolve: (p) => notesVault[p] ?? null }).markdown;
  check('embedded section survives prepare', full.includes('> [!embed] [Act notes > Act One](https://kuschonink.com/n/act-notes-abcdefghjkmn#act-one)') && full.includes('> The garage.') && !full.includes('^garage'), full);
}

if (fails) {
  console.error(`obsidian plugin: ${fails} failed`);
  process.exit(1);
}
console.log('obsidian plugin: all passed');
