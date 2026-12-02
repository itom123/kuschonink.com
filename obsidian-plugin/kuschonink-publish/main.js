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
const TOKEN_KEY = 'kuschonink-publish:token';
const DEFAULTS = { site: 'https://kuschonink.com' };
/** What the site takes (worker/notes.ts FILE_TYPES): pictures and PDFs. */
const FILE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', pdf: 'application/pdf' };
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif']);
/** 32 letters and digits without l, o, 0, 1: easy to read aloud, and 5 bits each with no bias. */
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

// ------------------------------------------------------------ pure functions

/** "Research Proposal (v2)" → "research-proposal-v2"; Chinese titles give "". */
function slugBase(title) {
  return String(title)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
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

/** The slug from a note's `kuschonink` property, or null. */
function slugFromUrl(u) {
  const m = /\/n\/([a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,79})\/?$/.exec(String(u || '').trim());
  return m ? m[1] : null;
}

const escText = (s) => String(s).replace(/([\\[\]*_`])/g, '\\$1');

/**
 * Obsidian Markdown → plain Markdown the site renders.
 * - frontmatter, %% comments %%, <!-- comments --> and ^block-ids go;
 * - ![[picture.png]] and ![](picture.png) become pictures sent with the note;
 * - [[Other note]] links to that note's published address, or is plain text when it has none;
 * - code (fenced and inline) is left exactly as written.
 * `ctx.resolve(path)` finds a vault file: { type: 'note', title, url } or
 * { type: 'file', ext, basename, read(): Promise<ArrayBuffer> }, or null.
 * Returns { markdown, files: [{ token, ext, read }] }; the caller names each
 * file (by hash) and calls `finish(markdown, names)`.
 */
function prepare(source, ctx) {
  let text = String(source).replace(/\r\n?/g, '\n');
  text = text.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '');
  const files = [];
  const fileToken = (file) => {
    const found = files.find((f) => f.key === file.key);
    if (found) return found.token;
    const token = `\u0000F${files.length}\u0000`;
    files.push({ key: file.key, token, ext: file.ext, read: file.read });
    return token;
  };
  const out = splitFences(text).map((seg) => (seg.code ? seg.text : prose(seg.text, ctx, fileToken)));
  return { markdown: out.join('').replace(/\n{3,}/g, '\n\n').trim() + '\n', files };
}

/** Put the files' final names in place of their tokens. */
function finish(markdown, slug, names) {
  return markdown.replace(/\u0000F(\d+)\u0000/g, (_m, i) => `/n/${slug}/${names[Number(i)]}`);
}

/** Fenced code blocks apart from the rest. */
function splitFences(text) {
  const lines = text.split('\n');
  const segs = [];
  let buf = [];
  let fence = null;
  const flush = (code) => {
    if (buf.length) segs.push({ code, text: buf.join('\n') + '\n' });
    buf = [];
  };
  for (const line of lines) {
    if (!fence) {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (m) {
        flush(false);
        fence = m[1];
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

const LINK = /(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)|(!?)\[\[([^\]\n]+?)\]\]|(!?)\[([^\]\n]*)\]\(\s*(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

function prose(text, ctx, fileToken) {
  // Comments go, but not from inline code.
  let t = text.replace(/(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)|%%[\s\S]*?(?:%%|$)|<!--[\s\S]*?(?:-->|$)/g, (m, ticks) => (ticks ? m : ''));
  t = t.replace(/[ \t]+\^[A-Za-z0-9-]+[ \t]*$/gm, '').replace(/^\^[A-Za-z0-9-]+[ \t]*$/gm, '');
  return t.replace(LINK, (m, ticks, wikiBang, wiki, mdBang, mdText, mdDest) => {
    if (ticks) return m; // inline code
    if (wiki !== undefined) return wikilink(wiki, wikiBang === '!', ctx, fileToken);
    return mdlink(m, mdText, mdDest, mdBang === '!', ctx, fileToken);
  });
}

function wikilink(inner, embed, ctx, fileToken) {
  const bar = inner.indexOf('|');
  const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
  const alias = bar < 0 ? '' : inner.slice(bar + 1).trim();
  const hash = target.indexOf('#');
  const path = hash < 0 ? target : target.slice(0, hash);
  const heading = hash < 0 ? '' : target.slice(hash + 1).replace(/^\^/, '');
  const r = path ? ctx.resolve(path) : null;
  const name = path.split('/').pop().replace(/\.md$/i, '');
  if (r && r.type === 'file') return fileRef(r, embed, embed && /^\d+(x\d+)?$/.test(alias) ? r.basename : alias || r.basename, fileToken);
  const shown = alias || (heading ? (name ? `${name} > ${heading}` : heading) : name);
  if (r && r.type === 'note' && r.url) return `[${escText(shown)}](${r.url})`;
  return escText(shown);
}

function mdlink(whole, label, dest, embed, ctx, fileToken) {
  let d = dest.trim().replace(/^<|>$/g, '');
  // Addresses elsewhere, on the site, and in-page anchors stay as they are.
  if (!d || /^[a-z][a-z0-9+.-]*:/i.test(d) || d.startsWith('#') || d.startsWith('/')) return whole;
  try {
    d = decodeURIComponent(d);
  } catch (e) {
    /* keep as written */
  }
  const r = ctx.resolve(d.split('#')[0]);
  if (r && r.type === 'file') return fileRef(r, embed, label || r.basename, fileToken);
  if (r && r.type === 'note' && r.url) return `[${label || escText(r.title)}](${r.url})`;
  return label || (r ? escText(r.title) : '');
}

function fileRef(r, embed, label, fileToken) {
  const ext = String(r.ext).toLowerCase();
  if (!FILE_TYPES[ext]) return escText(label);
  const token = fileToken({ key: r.key || r.path || r.basename + '.' + ext, ext, read: r.read });
  if (embed && IMAGE.has(ext)) return `![${escText(label)}](${token})`;
  return `[${escText(label)}](${token})`;
}

async function hashName(bytes, ext) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const b of digest.slice(0, 8)) hex += b.toString(16).padStart(2, '0');
  return `${hex}.${ext === 'jpeg' ? 'jpg' : ext}`;
}

const pure = { prepare, finish, slugBase, newSlug, slugFromUrl, hashName, splitFences, FILE_TYPES };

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
      this.addCommand({ id: 'copy-link', name: 'Copy the current note’s public link', checkCallback: (dry) => this.onNote(dry, (f) => this.copyLink(f), true) });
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
        if (!known) {
          const go = await ask(this.app, 'Publish to kuschonink.com?', [`“${title}” will be readable by anyone who has its link.`, 'It stays out of search engines unless the note has kuschonink-listed: true. Comments (%% … %%) are left out.'], 'Publish');
          if (!go) return;
        }
        const slug = known || newSlug(title);
        const source = await this.app.vault.read(file);
        const prepared = prepare(source, {
          resolve: (link) => {
            const dest = this.app.metadataCache.getFirstLinkpathDest(link, file.path);
            if (!dest) return null;
            if (dest.extension === 'md') return { type: 'note', title: dest.basename, url: slugFromUrl(this.fm(dest)[PROP]) ? String(this.fm(dest)[PROP]).trim() : null };
            return { type: 'file', key: dest.path, ext: dest.extension, basename: dest.basename, read: () => this.app.vault.readBinary(dest) };
          },
        });
        // Files: named by their content; only those the site doesn't have yet are sent.
        const there = await this.call('GET', `/v1/notes/${slug}`);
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
        const put = await this.call('PUT', `/v1/notes/${slug}`, JSON.stringify({ title, markdown, listed: fm[LISTED] === true, files: [...new Set(names)] }), 'application/json');
        if (put.status !== 200 && put.status !== 201) throw new Error(this.why(put));
        const url = put.data.url;
        if (fm[PROP] !== url) await this.app.fileManager.processFrontMatter(file, (f) => (f[PROP] = url));
        await this.copy(url);
        note.hide();
        new Notice(`${put.status === 201 ? 'Published' : 'Updated'}: ${url}\nLink copied.`, 8000);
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
        const res = await this.call('DELETE', `/v1/notes/${slug}`);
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
