'use strict';
// Publish to kuschonink.com: an Obsidian plugin that sends the open note to
// the site's Notes (worker/notes.ts), where it reads at kuschonink.com/n/<slug>
// in a WordPad window, unlisted, like a Notion page shared to the web.
// Plain JavaScript with no build step: copy this folder into
// <vault>/.obsidian/plugins/. How it works and how to set it up: docs/NOTES.md.
//
// Frontmatter it reads and writes:
//   kuschonink: https://kuschonink.com/n/<slug>   (written on first publish; the note's address)
//   title: …                                      (optional; else the file name)
//   kuschonink-listed: true                       (optional; lets search engines index it)

/** Obsidian's API, or null under Node (the tests load only the pure functions). */
let obsidian = null;
try {
  obsidian = require('obsidian');
} catch (e) {
  obsidian = null;
}

const PROP = 'kuschonink';
const LISTED = 'kuschonink-listed';
const NAMING_TOOL = 'reference-naming';
const TOKEN_KEY = 'kuschonink-publish:token';
const DEFAULTS = { site: 'https://kuschonink.com' };
/** What the site takes (worker/notes.ts FILE_TYPES): pictures, PDFs, video and audio. */
const FILE_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  pdf: 'application/pdf',
  mp4: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
};
/** Shown in place (a picture or a player) when embedded with ![[…]]. */
const SHOWN = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'mp4', 'webm', 'mp3', 'm4a', 'wav', 'ogg']);
/** 32 letters and digits without l, o, 0, 1: easy to read aloud, and 5 bits each with no bias. */
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
/** How deep ![[notes]] inside embedded notes go. */
const MAX_EMBED_DEPTH = 3;

// ------------------------------------------------------------ pure functions

/** "Research Proposal (v2)" → "research-proposal-v2"; Chinese titles give "". */
function slugBase(title) {
  return String(title)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

function randomId(n = 12) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (const b of bytes) s += ALPHABET[b % 32];
  return s;
}

/** A new note's address: readable words plus 12 random characters (60 bits), so an unlisted link can't be guessed. */
function newSlug(title) {
  const base = slugBase(title);
  const id = randomId(12);
  return base ? `${base}-${id}` : id;
}

// The private tool keeps its reserved address even after withdrawal. The extra
// path segment also makes a private write fail on older, public-only Workers.
function publishingTarget(fm, title) {
  const known = slugFromUrl(fm[PROP]);
  const tool = fm['kuschonink-tool'];
  if (tool != null && tool !== NAMING_TOOL) throw new Error('Unknown kuschonink-tool. Check the note properties before publishing.');
  if (tool === NAMING_TOOL && known && known !== NAMING_TOOL) throw new Error('The tool needs its reserved address.');
  const owner = tool === NAMING_TOOL || known === NAMING_TOOL;
  const slug = owner ? NAMING_TOOL : known || newSlug(title);
  return { slug, owner, path: `/v1/notes/${slug}${owner ? '/owner' : ''}` };
}

/** The slug from a note's `kuschonink` property, or null. */
function slugFromUrl(u) {
  const m = /\/n\/([a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,79})\/?$/.exec(String(u || '').trim());
  return m ? m[1] : null;
}

/** A heading's anchor on the site: the same rule as headingSlug() in worker/notes.ts. */
function headingSlug(text) {
  return String(text)
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~=]/g, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

const escText = (s) => String(s).replace(/([\\[\]*_`])/g, '\\$1');
const INLINE_CODE = /(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)/;

/**
 * Obsidian Markdown → the Markdown the site renders (worker/notes.ts).
 * - frontmatter, %% comments %%, <!-- comments --> and ^block-ids go;
 * - ![[picture.png|300]] and ![](picture.png) become pictures sent with the note, at that width;
 *   video and audio files become players, other files (PDF) links;
 * - [[Other note]] and [[Other note#Heading]] link to its published address,
 *   or are plain text when it has none; [[#Heading]] goes to that heading here;
 * - ^[inline footnotes] become ordinary footnotes;
 * - code (fenced and inline) is left exactly as written.
 * Embedded notes and Dataview are done before this, by expand().
 * `ctx.resolve(path)` finds a vault file: { type: 'note', title, url } or
 * { type: 'file', ext, basename, read(): Promise<ArrayBuffer> }, or null.
 * Returns { markdown, files: [{ token, ext, read }] }; the caller names each
 * file (by hash) and calls `finish(markdown, names)`.
 */
function prepare(source, ctx) {
  let text = stripFrontmatter(String(source).replace(/\r\n?/g, '\n'));
  const files = [];
  const fileToken = (file) => {
    const found = files.find((f) => f.key === file.key);
    if (found) return found.token;
    const token = `\u0000F${files.length}\u0000`;
    files.push({ key: file.key, token, ext: file.ext, read: file.read });
    return token;
  };
  const notes = [];
  const out = splitFences(text).map((seg) => (seg.code ? seg.text : prose(seg.text, ctx, fileToken, notes)));
  let markdown = out.join('').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  if (notes.length) markdown += '\n' + notes.map((n, i) => `[^inline-${i + 1}]: ${n}`).join('\n') + '\n';
  return { markdown, files };
}

const stripFrontmatter = (t) => t.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '');

/** Put the files' final names in place of their tokens. */
function finish(markdown, slug, names) {
  return markdown.replace(/\u0000F(\d+)\u0000/g, (_m, i) => `/n/${slug}/${names[Number(i)]}`);
}

/** Fenced code blocks apart from the rest; `info` is a block's language line (```dataview). */
function splitFences(text) {
  const lines = text.split('\n');
  const segs = [];
  let buf = [];
  let fence = null;
  let info = '';
  const flush = (code) => {
    if (buf.length) segs.push(code ? { code, info, text: buf.join('\n') + '\n' } : { code, text: buf.join('\n') + '\n' });
    buf = [];
  };
  for (const line of lines) {
    if (!fence) {
      const m = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
      if (m) {
        flush(false);
        fence = m[1];
        info = m[2].toLowerCase();
      }
      buf.push(line);
    } else {
      buf.push(line);
      const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) {
        fence = null;
        flush(true);
      }
    }
  }
  flush(!!fence);
  const joined = segs.map((s) => s.text).join('');
  // splitting added a final newline the text may not have had
  if (!text.endsWith('\n') && joined.endsWith('\n') && segs.length) segs[segs.length - 1].text = segs[segs.length - 1].text.slice(0, -1);
  return segs;
}

const LINK = /(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)|(!?)\[\[([^\]\n]+?)\]\]|(!?)\[([^\]\n]*)\]\(\s*(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)|\^\[((?:[^\[\]]|\[[^\]]*\])*)\]/g;

function prose(text, ctx, fileToken, notes) {
  // Comments go, but not from inline code.
  let t = text.replace(/(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)|%%[\s\S]*?(?:%%|$)|<!--[\s\S]*?(?:-->|$)/g, (m, ticks) => (ticks ? m : ''));
  t = t.replace(/[ \t]+\^[A-Za-z0-9-]+[ \t]*$/gm, '').replace(/^\^[A-Za-z0-9-]+[ \t]*$/gm, '');
  return t.replace(LINK, (m, ticks, wikiBang, wiki, mdBang, mdText, mdDest, inline) => {
    if (ticks) return m; // inline code
    if (inline !== undefined) {
      notes.push(inline.replace(/\s*\n\s*/g, ' ').trim());
      return `[^inline-${notes.length}]`;
    }
    if (wiki !== undefined) return wikilink(wiki, wikiBang === '!', ctx, fileToken);
    return mdlink(m, mdText, mdDest, mdBang === '!', ctx, fileToken);
  });
}

/** "300" or "300x200": a picture's size in ![[x.png|300]] or ![alt|300](x.png). */
const SIZE = /^\d{1,4}(x\d{1,4})?$/;

function wikilink(inner, embed, ctx, fileToken) {
  const bar = inner.indexOf('|');
  const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
  const alias = bar < 0 ? '' : inner.slice(bar + 1).trim();
  const hash = target.indexOf('#');
  const path = hash < 0 ? target : target.slice(0, hash);
  const heading = hash < 0 ? '' : target.slice(hash + 1);
  const r = path ? ctx.resolve(path) : null;
  const name = path.split('/').pop().replace(/\.md$/i, '');
  if (r && r.type === 'file') {
    const size = embed && SIZE.test(alias) ? alias : '';
    return fileRef(r, embed, size ? r.basename : alias || r.basename, fileToken, size);
  }
  const anchor = heading && !heading.startsWith('^') ? `#${headingSlug(heading)}` : '';
  const shownHeading = heading.replace(/^\^.*/, '');
  const shown = alias || (shownHeading ? (name ? `${name} > ${shownHeading}` : shownHeading) : name || heading);
  if (!path && anchor) return `[${escText(shown)}](${anchor})`; // [[#Heading]] in this note
  if (r && r.type === 'note' && r.url) return `[${escText(shown)}](${r.url}${anchor})`;
  return escText(shown);
}

function mdlink(whole, label, dest, embed, ctx, fileToken) {
  let d = dest.trim().replace(/^<|>$/g, '');
  // ![alt|300](x.png): Obsidian's picture size.
  let size = '';
  const sized = /^(.*?)\|(\d{1,4}(?:x\d{1,4})?)$/.exec(label);
  if (embed && sized) {
    label = sized[1];
    size = sized[2];
  }
  // [text](#Some%20heading): a heading in this note.
  if (d.startsWith('#')) {
    let h = d.slice(1);
    try {
      h = decodeURIComponent(h);
    } catch (e) {
      /* keep as written */
    }
    return `[${label}](#${headingSlug(h)})`;
  }
  // Addresses elsewhere and on the site stay as they are.
  if (!d || /^[a-z][a-z0-9+.-]*:/i.test(d) || d.startsWith('/')) return size ? whole.replace(/\|\d{1,4}(?:x\d{1,4})?\]/, ']').replace(/\)$/, ` "=${size}")`) : whole;
  try {
    d = decodeURIComponent(d);
  } catch (e) {
    /* keep as written */
  }
  const [path, heading] = d.split('#');
  const r = ctx.resolve(path);
  if (r && r.type === 'file') return fileRef(r, embed, label || r.basename, fileToken, size);
  if (r && r.type === 'note' && r.url) return `[${label || escText(r.title)}](${r.url}${heading ? `#${headingSlug(heading)}` : ''})`;
  return label || (r ? escText(r.title) : '');
}

function fileRef(r, embed, label, fileToken, size) {
  const ext = String(r.ext).toLowerCase();
  if (!FILE_TYPES[ext]) return escText(label);
  const token = fileToken({ key: r.key || r.path || r.basename + '.' + ext, ext, read: r.read });
  if (embed && SHOWN.has(ext)) return `![${escText(label)}](${token}${size ? ` "=${size}"` : ''})`;
  return `[${escText(label)}](${token})`;
}

/**
 * Before prepare(): what only Obsidian knows.
 * - ![[Other note]], ![[Other note#Heading]] and ![[Other note#^block]] put
 *   that note (or that part of it) in place, in an embedded-object box
 *   (> [!embed]), as Obsidian shows it; up to three notes deep, never in a loop.
 * - ```dataview blocks become their results, through Dataview's own API
 *   (ctx.dataview(query) → Markdown, or null to leave the block as written);
 *   ```dataviewjs blocks run code, so they are left out (ctx.leftOut is told).
 * ctx.resolve(path) as for prepare(); a note also has read() → its Markdown.
 */
async function expand(source, ctx, depth = 0, seen = new Set()) {
  const text = stripFrontmatter(String(source).replace(/\r\n?/g, '\n'));
  const out = [];
  for (const seg of splitFences(text)) {
    if (seg.code && seg.info === 'dataview' && ctx.dataview) {
      const query = seg.text.replace(/^[^\n]*\n/, '').replace(/\n?[ ]{0,3}(`{3,}|~{3,})\s*\n?$/, '');
      const result = await ctx.dataview(query);
      out.push(result == null ? seg.text : result.trim() + '\n');
    } else if (seg.code && seg.info === 'dataviewjs') {
      if (ctx.leftOut) ctx.leftOut('dataviewjs');
    } else if (seg.code) {
      out.push(seg.text);
    } else {
      out.push(await embedNotes(seg.text, ctx, depth, seen));
    }
  }
  return out.join('');
}

async function embedNotes(text, ctx, depth, seen) {
  const re = new RegExp(`${INLINE_CODE.source}|!\\[\\[([^\\]\\n]+?)\\]\\]`, 'g');
  const parts = [];
  let last = 0;
  for (let m; (m = re.exec(text)); ) {
    if (m[1] !== undefined) continue; // inline code
    const inner = m[2];
    const target = inner.split('|')[0].trim();
    const hash = target.indexOf('#');
    const path = hash < 0 ? target : target.slice(0, hash);
    const part = hash < 0 ? '' : target.slice(hash + 1);
    const r = path ? ctx.resolve(path) : null;
    if (!r || r.type !== 'note' || !r.read) continue; // pictures and files: prepare() does those
    parts.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    const key = `${r.key || r.title}#${part}`;
    const titled = part ? `${r.title} > ${part.replace(/^\^/, '')}` : r.title;
    const head = `> [!embed] ${r.url ? `[${escText(titled)}](${r.url}${part && !part.startsWith('^') ? `#${headingSlug(part)}` : ''})` : escText(titled)}`;
    if (depth >= MAX_EMBED_DEPTH || seen.has(key)) {
      parts.push(`\n${head}\n`);
      continue;
    }
    let body = stripFrontmatter(String(await r.read()).replace(/\r\n?/g, '\n'));
    body = part.startsWith('^') ? blockOf(body, part.slice(1)) : part ? sectionOf(body, part) : body;
    const inner2 = await expand(body, ctx, depth + 1, new Set([...seen, key]));
    const quoted = inner2.trim().split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
    // An embed stands as its own block, whatever was around it on the line.
    parts.push(`\n${head}\n${quoted}\n\n`);
  }
  parts.push(text.slice(last));
  return parts.join('');
}

/** The part of a note under one heading, down to the next heading as big or bigger. */
function sectionOf(md, heading) {
  const want = headingSlug(heading);
  const lines = md.split('\n');
  const at = lines.findIndex((l) => {
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    return h && headingSlug(h[2]) === want;
  });
  if (at < 0) return '';
  const level = /^(#{1,6})/.exec(lines[at])[1].length;
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) {
    const h = /^(#{1,6})\s/.exec(lines[i]);
    if (h && h[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(at, end).join('\n');
}

/** The paragraph or list item that ends in ^id. */
function blockOf(md, id) {
  const lines = md.split('\n');
  const at = lines.findIndex((l) => new RegExp(`(^|\\s)\\^${id.replace(/[^\w-]/g, '')}\\s*$`).test(l));
  if (at < 0) return '';
  if (/^\s*([-*+]|\d+[.)])\s/.test(lines[at])) return lines[at];
  let start = at;
  while (start > 0 && lines[start - 1].trim() !== '') start--;
  return lines.slice(start, at + 1).join('\n');
}

async function hashName(bytes, ext) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const b of digest.slice(0, 8)) hex += b.toString(16).padStart(2, '0');
  return `${hex}.${ext === 'jpeg' ? 'jpg' : ext}`;
}

const pure = { prepare, expand, finish, slugBase, newSlug, slugFromUrl, publishingTarget, headingSlug, hashName, splitFences, FILE_TYPES };

// ------------------------------------------------------------ the plugin

if (!obsidian) {
  module.exports = pure;
} else {
  const { Plugin, PluginSettingTab, Setting, Notice, Modal, TFile, requestUrl } = obsidian;

  class Confirm extends Modal {
    constructor(app, title, text, cta, done) {
      super(app);
      this.title = title;
      this.text = text;
      this.cta = cta;
      this.done = done;
      this.answer = false;
    }
    onOpen() {
      this.titleEl.setText(this.title);
      for (const p of this.text) this.contentEl.createEl('p', { text: p });
      new Setting(this.contentEl)
        .addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()))
        .addButton((b) =>
          b.setButtonText(this.cta).setCta().onClick(() => {
            this.answer = true;
            this.close();
          }),
        );
    }
    onClose() {
      this.contentEl.empty();
      this.done(this.answer);
    }
  }
  const ask = (app, title, text, cta) => new Promise((resolve) => new Confirm(app, title, text, cta, resolve).open());

  class KuschoninkPublish extends Plugin {
    async onload() {
      await this.loadSettings();
      await this.adoptLocalKey();
      this.addRibbonIcon('send', 'Publish to kuschonink.com', () => this.withActive((f) => this.publish(f)));
      this.addCommand({ id: 'publish', name: 'Publish or update the current note', checkCallback: (dry) => this.onNote(dry, (f) => this.publish(f)) });
      this.addCommand({ id: 'copy-link', name: 'Copy the current note’s link', checkCallback: (dry) => this.onNote(dry, (f) => this.copyLink(f), true) });
      this.addCommand({ id: 'unpublish', name: 'Unpublish the current note', checkCallback: (dry) => this.onNote(dry, (f) => this.unpublish(f), true) });
      this.registerEvent(
        this.app.workspace.on('file-menu', (menu, file) => {
          if (!(file instanceof TFile) || file.extension !== 'md') return;
          const live = !!slugFromUrl(this.fm(file)[PROP]);
          menu.addItem((i) => i.setTitle(live ? 'Update on kuschonink.com' : 'Publish to kuschonink.com').setIcon('send').onClick(() => this.publish(file)));
          if (live) {
            menu.addItem((i) => i.setTitle('Copy kuschonink.com link').setIcon('link').onClick(() => this.copyLink(file)));
            menu.addItem((i) => i.setTitle('Unpublish from kuschonink.com').setIcon('trash').onClick(() => this.unpublish(file)));
          }
        }),
      );
      this.addSettingTab(new Settings(this.app, this));
    }

    // Settings, the publishing key among them, live in this plugin's data.json,
    // like every plugin's. With Remotely Save's "Sync config dir" on, that file
    // (with main.js and manifest.json) travels to every device, so the key is
    // pasted once for all of them.
    async loadSettings() {
      this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    }
    async saveSettings() {
      await this.saveData(this.settings);
    }
    /** Remotely Save brought a newer data.json from another device. */
    async onExternalSettingsChange() {
      await this.loadSettings();
    }
    /** Version 0.1 kept the key in this device's local storage: move it into the settings once. */
    async adoptLocalKey() {
      let old = '';
      try {
        old = (typeof this.app.loadLocalStorage === 'function' ? this.app.loadLocalStorage(TOKEN_KEY) : window.localStorage.getItem(TOKEN_KEY)) || '';
      } catch (e) {
        old = '';
      }
      if (!old) return;
      if (!this.settings.token) {
        this.settings.token = old;
        await this.saveSettings();
      }
      try {
        if (typeof this.app.saveLocalStorage === 'function') this.app.saveLocalStorage(TOKEN_KEY, null);
        else window.localStorage.removeItem(TOKEN_KEY);
      } catch (e) {
        /* nothing left to tidy */
      }
    }
    getToken() {
      return String(this.settings.token || '').trim();
    }
    async setToken(v) {
      this.settings.token = String(v || '').trim();
      await this.saveSettings();
    }

    fm(file) {
      const c = this.app.metadataCache.getFileCache(file);
      return (c && c.frontmatter) || {};
    }
    withActive(fn) {
      const f = this.app.workspace.getActiveFile();
      if (f && f.extension === 'md') fn(f);
      else new Notice('Open a note first.');
    }
    onNote(dry, fn, needsLive) {
      const f = this.app.workspace.getActiveFile();
      const ok = !!f && f.extension === 'md' && (!needsLive || !!slugFromUrl(this.fm(f)[PROP]));
      if (ok && !dry) fn(f);
      return ok;
    }
    base() {
      return String(this.settings.site || DEFAULTS.site).replace(/\/+$/, '');
    }
    async call(method, path, body, contentType) {
      const token = this.getToken();
      if (!token) throw new Error('No publishing key: Settings ▸ Publish to kuschonink.com.');
      const res = await requestUrl({ url: this.base() + path, method, body, contentType, headers: { authorization: `Bearer ${token}` }, throw: false });
      let data = {};
      try {
        data = res.json;
      } catch (e) {
        data = {};
      }
      return { status: res.status, data: data || {} };
    }

    async publish(file) {
      if (this.busy) return new Notice('Still publishing…');
      this.busy = true;
      const note = new Notice('Publishing…', 0);
      try {
        const fm = this.fm(file);
        const title = (typeof fm.title === 'string' && fm.title.trim()) || file.basename;
        const known = slugFromUrl(fm[PROP]);
        const target = publishingTarget(fm, title);
        if (target.owner && fm[LISTED] === true) throw new Error('The naming tool is private. Remove kuschonink-listed: true.');
        if (!known) {
          const message = target.owner ? [`“${title}” will open after you sign in as Administrator.`] : [`“${title}” will be readable by anyone who has its link.`, 'It stays out of search engines unless the note has kuschonink-listed: true. Comments (%% … %%) are left out.'];
          const go = await ask(this.app, 'Publish to kuschonink.com?', message, 'Publish');
          if (!go) return;
        }
        const { slug, path } = target;
        const source = await this.app.vault.read(file);
        const resolve = (link) => {
          const dest = this.app.metadataCache.getFirstLinkpathDest(link, file.path);
          if (!dest) return null;
          if (dest.extension === 'md') {
            const props = this.fm(dest);
            const destSlug = slugFromUrl(props[PROP]);
            const url = destSlug ? String(props[PROP]).trim() : null;
            // A protected note embedded in a public one stays a link.
            const protectedNote = destSlug === NAMING_TOOL || props['kuschonink-tool'] === NAMING_TOOL;
            return { type: 'note', key: dest.path, title: dest.basename, url, read: protectedNote ? null : () => this.app.vault.cachedRead(dest) };
          }
          return { type: 'file', key: dest.path, ext: dest.extension, basename: dest.basename, read: () => this.app.vault.readBinary(dest) };
        };
        // Embedded notes and Dataview first (only Obsidian knows them), then the rest.
        const leftOut = new Set();
        const dv = this.app.plugins && this.app.plugins.plugins && this.app.plugins.plugins.dataview && this.app.plugins.plugins.dataview.api;
        const expanded = await expand(source, {
          resolve,
          dataview: dv && typeof dv.queryMarkdown === 'function'
            ? async (query) => {
                try {
                  const r = await dv.queryMarkdown(query, file.path);
                  return r && r.successful ? String(r.value) : null;
                } catch (e) {
                  return null;
                }
              }
            : null,
          leftOut: (what) => leftOut.add(what),
        });
        const prepared = prepare(expanded, { resolve });
        if (target.owner && prepared.files.length) throw new Error('The private naming tool takes text only.');
        // Files: named by their content; only those the site doesn't have yet are sent.
        const there = await this.call('GET', path);
        if (there.status !== 200 && there.status !== 404) throw new Error(this.why(there));
        const have = new Set(there.status === 200 ? there.data.files || [] : []);
        const names = [];
        let i = 0;
        for (const f of prepared.files) {
          i++;
          const bytes = await f.read();
          const name = await hashName(bytes, f.ext);
          names.push(name);
          if (have.has(name)) continue;
          note.setMessage(`Publishing… picture ${i} of ${prepared.files.length}`);
          const up = await this.call('PUT', `/v1/notes/${slug}/files/${name}`, bytes, FILE_TYPES[f.ext.toLowerCase()]);
          if (up.status !== 201) throw new Error(this.why(up));
          have.add(name);
        }
        const markdown = finish(prepared.markdown, slug, names);
        const put = await this.call('PUT', path, JSON.stringify({ title, markdown, listed: fm[LISTED] === true, files: [...new Set(names)] }), 'application/json');
        if (put.status !== 200 && put.status !== 201) throw new Error(this.why(put));
        const url = put.data.url;
        if (fm[PROP] !== url) await this.app.fileManager.processFrontMatter(file, (f) => (f[PROP] = url));
        await this.copy(url);
        note.hide();
        const skipped = leftOut.has('dataviewjs') ? '\nDataviewJS blocks were left out: they run code, which a web page can’t.' : '';
        new Notice(`${put.status === 201 ? 'Published' : 'Updated'}: ${url}\nLink copied.${skipped}`, 8000);
      } catch (e) {
        note.hide();
        new Notice(`Not published. ${e.message}`, 10000);
      } finally {
        this.busy = false;
      }
    }

    async unpublish(file) {
      const fm = this.fm(file);
      const slug = slugFromUrl(fm[PROP]);
      if (!slug) return new Notice('This note isn’t published.');
      const go = await ask(this.app, 'Unpublish from kuschonink.com?', [`${fm[PROP]} will stop working at once, and its pictures are deleted from the site. The note in your vault stays as it is.`], 'Unpublish');
      if (!go) return;
      try {
        const res = await this.call('DELETE', publishingTarget(fm, file.basename).path);
        if (res.status !== 200) throw new Error(this.why(res));
        await this.app.fileManager.processFrontMatter(file, (f) => {
          delete f[PROP];
        });
        new Notice('Unpublished.');
      } catch (e) {
        new Notice(`Not unpublished. ${e.message}`, 10000);
      }
    }

    async copyLink(file) {
      const url = this.fm(file)[PROP];
      if (!slugFromUrl(url)) return new Notice('This note isn’t published.');
      await this.copy(String(url).trim());
      new Notice('Link copied.');
    }
    async copy(text) {
      try {
        await navigator.clipboard.writeText(text);
      } catch (e) {
        /* the Notice still shows the link */
      }
    }
    why(res) {
      const e = res.data && res.data.error;
      if (res.status === 401) return 'The publishing key is wrong.';
      if (res.status === 503) return 'Publishing is switched off on the site (no key or no bucket).';
      if (res.status === 429) return 'Too many requests; wait a minute.';
      if (e === 'missing_files') return 'Some pictures didn’t arrive; try again.';
      if (res.status === 413) return 'A picture or the note is too large.';
      return `The site said ${res.status}${e ? ` (${e})` : ''}.`;
    }
  }

  class Settings extends PluginSettingTab {
    constructor(app, plugin) {
      super(app, plugin);
      this.plugin = plugin;
    }
    display() {
      const { containerEl } = this;
      containerEl.empty();
      new Setting(containerEl)
        .setName('Site')
        .setDesc('Where notes are published.')
        .addText((t) =>
          t.setPlaceholder(DEFAULTS.site).setValue(this.plugin.settings.site).onChange(async (v) => {
            this.plugin.settings.site = v.trim() || DEFAULTS.site;
            await this.plugin.saveSettings();
          }),
        );
      new Setting(containerEl)
        .setName('Publishing key')
        .setDesc('The NOTES_TOKEN secret set on the site. Saved in this plugin’s settings, so Remotely Save carries it to your other devices when it syncs the config folder.')
        .addText((t) => {
          t.inputEl.type = 'password';
          t.setPlaceholder(this.plugin.getToken() ? '•••••••• (saved)' : 'Paste the key').onChange(async (v) => {
            if (v.trim()) await this.plugin.setToken(v);
          });
        })
        .addButton((b) =>
          b.setButtonText('Forget').onClick(async () => {
            await this.plugin.setToken('');
            this.display();
          }),
        );
      new Setting(containerEl)
        .setName('Check')
        .setDesc('Ask the site whether the key works.')
        .addButton((b) =>
          b.setButtonText('Check').onClick(async () => {
            try {
              const res = await this.plugin.call('GET', '/v1/notes');
              new Notice(res.status === 200 ? `Connected. ${res.data.notes.length} note(s) published.` : this.plugin.why(res), 8000);
            } catch (e) {
              new Notice(e.message, 8000);
            }
          }),
        );
    }
  }

  module.exports = KuschoninkPublish;
  module.exports.default = KuschoninkPublish;
}
