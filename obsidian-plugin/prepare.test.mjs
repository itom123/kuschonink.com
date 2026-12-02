// npm test: the Obsidian plugin's conversion (obsidian-plugin/kuschonink-publish/main.js).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { prepare, finish, slugBase, newSlug, slugFromUrl, hashName } = require('./kuschonink-publish/main.js');

let fails = 0;
const check = (name, ok, got) => {
  if (!ok) {
    fails++;
    console.error(`FAIL ${name}`, got === undefined ? '' : JSON.stringify(got));
  }
};

const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]).buffer;
const vault = {
  'pic.png': { type: 'file', key: 'att/pic.png', ext: 'png', basename: 'pic', read: async () => png },
  'Doc.pdf': { type: 'file', key: 'att/Doc.pdf', ext: 'pdf', basename: 'Doc', read: async () => png },
  'clip.mp4': { type: 'file', key: 'clip.mp4', ext: 'mp4', basename: 'clip', read: async () => png },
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
[[Private note#Heading|alias]] and [the pdf](Doc.pdf) and ![[clip.mp4]]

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
check('picture embed', md.includes('![pic](/n/proposal-abcdefghjkmn/aaaaaaaaaaaaaaaa.png) ![pic](/n/proposal-abcdefghjkmn/aaaaaaaaaaaaaaaa.png) ![A caption](/n/proposal-abcdefghjkmn/aaaaaaaaaaaaaaaa.png)'), md);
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

if (fails) {
  console.error(`obsidian plugin: ${fails} failed`);
  process.exit(1);
}
console.log('obsidian plugin: all passed');
