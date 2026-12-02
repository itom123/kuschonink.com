# Notes: the owner's manual

每一节先写中文，再写英文。Every section is in Chinese first, then English.

- [1. Notes 是什么 What Notes is](#1-notes-是什么-what-notes-is)
- [2. 第一次：开通 Once: turning it on](#2-第一次开通-once-turning-it-on)
- [3. 发布、更新、撤回 Publishing, updating, withdrawing](#3-发布更新撤回-publishing-updating-withdrawing)
- [4. 支持的写法 What carries over from Obsidian](#4-支持的写法-what-carries-over-from-obsidian)
- [5. 谁能看到 Who can see a note](#5-谁能看到-who-can-see-a-note)
- [6. 文件在哪里 Where things are](#6-文件在哪里-where-things-are)
- [7. 在本机试 Trying it on your computer](#7-在本机试-trying-it-on-your-computer)

---

## 1. Notes 是什么 What Notes is

在 Obsidian 里写好的笔记，用一个命令发布到 `kuschonink.com/n/<地址>`，像 Notion 的“分享到网页”一样：得到一个链接，发给谁都能打开。笔记在 Xiangyin 98 的**写字板**窗口里打开，和 About.doc 一样是一张白纸。

- 发布、修改、撤回都**立刻生效**：不经过 GitHub，不重新构建网站。笔记和图片存在私有的 R2 存储桶 `kuschonink-notes` 里，只有 Worker 能读写。
- 默认**不公开列出**：只有拿到链接的人能看到（第 5 节）。

A note written in Obsidian is published with one command to
`kuschonink.com/n/<address>`, as Notion's "Share to web" does: you get a link
that anyone you send it to can open. It opens in a **WordPad** window on
Xiangyin 98, a sheet of paper like About.doc.

- Publishing, changing and withdrawing take effect **at once**: no GitHub, no
  rebuild. Notes and their pictures live in the private R2 bucket
  `kuschonink-notes`, which only the Worker reads and writes.
- **Unlisted** unless you say otherwise: only people with the link see a
  note (section 5).

## 2. 第一次：开通 Once: turning it on

1. Cloudflare 控制台 → **R2** → **Create bucket**，名字写 `kuschonink-notes`。不要打开 Public access，不要连接自定义域名。**这一步要在合并这个 PR 之前做**，否则部署会因为找不到存储桶而停下（网站保持原样，不会坏）。
2. Workers & Pages → kuschonink → Settings → Variables and Secrets，加一个 Secret：`NOTES_TOKEN`，32 个以上的随机字符，这是发布密钥。生成方法：
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`。
   它只存在 Cloudflare 和你的 Obsidian 里，**不要写进仓库、笔记或聊天**。
3. 合并 PR（`main` 会自动部署）。
4. 安装插件：把仓库里的 `obsidian-plugin/kuschonink-publish/` 整个文件夹复制到库的 `.obsidian/plugins/` 里，在 Obsidian 的“第三方插件”里打开 **Publish to kuschonink.com**。
5. 插件设置 → **Publishing key** 粘贴同一个 `NOTES_TOKEN` → **Check**。看到 “Connected” 就好了。密钥只存在这台设备上（Obsidian 的本地存储），不在库的文件里，也不会被同步插件带走；每台设备各自粘贴一次。

Steps:

1. Cloudflare dashboard → **R2** → **Create bucket**, named
   `kuschonink-notes`. No public access, no custom domain. **Do this before
   the pull request is merged**: a deploy whose bucket doesn't exist stops,
   and the old site stays live.
2. Workers & Pages → kuschonink → Settings → Variables and Secrets, add a
   secret `NOTES_TOKEN`: 32 or more random characters, the publishing key.
   Make one with
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
   It lives only in Cloudflare and in your Obsidian: **never in the
   repository, a note or a chat**.
3. Merge the pull request (`main` deploys itself).
4. Install the plugin: copy the folder `obsidian-plugin/kuschonink-publish/`
   into the vault's `.obsidian/plugins/` and turn on **Publish to
   kuschonink.com** under Community plugins.
5. Plugin settings → **Publishing key**, paste the same `NOTES_TOKEN` →
   **Check**. "Connected" means it works. The key is kept on that device only
   (Obsidian's local storage), never in the vault's files, so a sync plugin
   never carries it; paste it once on each device.

## 3. 发布、更新、撤回 Publishing, updating, withdrawing

- **发布**：打开笔记，命令面板 → “Publish or update the current note”，或左侧栏的纸飞机按钮，或在文件上右键 → “Publish to kuschonink.com”。第一次会先问一句。完成后链接已复制，笔记的属性里多了 `kuschonink: https://kuschonink.com/n/…`。
- **更新**：改完再发布一次。地址不变，“更新于”的日期会变。
- **撤回**：命令 “Unpublish the current note” 或右键 → “Unpublish from kuschonink.com”。链接立刻失效，图片从网站删除，库里的笔记不变。
- **复制链接**：命令 “Copy the current note’s public link”。
- 地址由标题的英文单词加 12 个随机字符组成（中文标题只有随机字符），所以猜不到。删掉 `kuschonink` 属性再发布，就会得到一个新地址（旧地址要先撤回）。

- **Publish**: open the note, then Command palette → "Publish or update the
  current note", the paper-plane button in the ribbon, or right-click the
  file → "Publish to kuschonink.com". The first time it asks once. Then the
  link is on the clipboard and the note has a property
  `kuschonink: https://kuschonink.com/n/…`.
- **Update**: edit and publish again. Same address; the "Updated" date
  changes.
- **Withdraw**: "Unpublish the current note", or right-click →
  "Unpublish from kuschonink.com". The link stops working at once, the
  pictures are deleted from the site, and the note in the vault stays.
- **Copy the link**: "Copy the current note’s public link".
- An address is the title's English words plus 12 random characters (a
  Chinese title gives only the random part), so it can't be guessed.
  Removing the `kuschonink` property and publishing again gives a new
  address (withdraw the old one first).

## 4. 支持的写法 What carries over from Obsidian

| Obsidian | 网站上 On the site |
| --- | --- |
| 标题、列表、表格、任务、脚注、删除线、代码 Headings, lists, tables, tasks, footnotes, strikethrough, code | 照常 As written |
| `![[图片.png]]`、`![](图片.png)` Pictures in the vault | 和笔记一起上传 Sent with the note (PNG, JPEG, GIF, WebP, AVIF) |
| `[[文件.pdf]]` PDFs | 上传，成为链接 Sent, as a link |
| `[[另一篇笔记]]` Links to notes | 那篇也发布了：链接；没有：普通文字 A link if that note is published, else plain text |
| `> [!note] 标题` Callouts | 带标题的方框 A titled box |
| `==高亮==` Highlights | 黄色高亮 Highlighted |
| `%% 注释 %%`、`<!-- -->` Comments | **不发布** Left out |
| 属性（frontmatter） Properties | **不发布** Left out |
| `^块 id` Block ids | 去掉 Removed |
| HTML、公式、Dataview、视频嵌入 HTML, maths, Dataview, embedded video | 当作文字，或只显示名字 Shown as text, or by name |

- 页面标题是属性 `title`，没有就用文件名。笔记以一级标题开头时，不再另加标题。
- The page's title is the `title` property, else the file name. A note that
  starts with a level-1 heading gets no second one.

## 5. 谁能看到 Who can see a note

- 默认：拿到链接的人。页面带 `noindex` 和 `X-Robots-Tag`，不在 sitemap 里，网站上没有任何笔记列表；点笔记里的外部链接时，对方网站看不到这个地址（`Referrer-Policy: no-referrer`）。
- 想让搜索引擎收录：在笔记属性里加 `kuschonink-listed: true` 再发布。
- 这不是密码保护：链接被转发，收到的人也能看。真正私密的内容不要发布。

- By default: whoever has the link. The page carries `noindex` and
  `X-Robots-Tag`, isn't in the sitemap, and nothing on the site lists notes;
  a site a note links to never sees its address
  (`Referrer-Policy: no-referrer`).
- To let search engines index a note: add the property
  `kuschonink-listed: true` and publish again.
- It isn't a password: a forwarded link works for whoever gets it. Don't
  publish what must stay private.

## 6. 文件在哪里 Where things are

| Path | What |
| --- | --- |
| `worker/notes.ts` | 读者的 `/n/<slug>` 和插件的 `/v1/notes/*`；Markdown → HTML（micromark：不允许原始 HTML 和危险链接）。Readers' pages and the plugin's API; Markdown to HTML (micromark: no raw HTML, no unsafe links) |
| `src/pages/n/shell.astro` | 每篇笔记套用的写字板页面（`/n/shell` 本身不对外）。The WordPad page each note is poured into (`/n/shell` itself is never served) |
| `src/styles/apps.css` | `.note`：表格、标注框、代码、高亮。Tables, callouts, code, highlights |
| `obsidian-plugin/kuschonink-publish/` | Obsidian 插件（纯 JavaScript，不用构建）。The plugin (plain JavaScript, no build) |
| R2 `kuschonink-notes` | `notes/<slug>.json`（标题、Markdown、日期、图片列表），`files/<slug>/<hash>.<ext>` |

API（都要 `Authorization: Bearer <NOTES_TOKEN>`）All with the key:

- `GET /v1/notes`：已发布的笔记 Published notes
- `GET /v1/notes/<slug>`：一篇的信息 One note's details
- `PUT /v1/notes/<slug>/files/<hash>.<ext>`：上传图片 A picture (≤ 20 MB)
- `PUT /v1/notes/<slug>`：`{ title, markdown, listed, files }`，图片要先上传 Pictures first
- `DELETE /v1/notes/<slug>`：撤回 Withdraw

## 7. 在本机试 Trying it on your computer

`.dev.vars` 里加一个假的 `NOTES_TOKEN`（32 个字符以上），然后 `npm run build && npm run preview`。本机的 R2 是 Wrangler 模拟的，空的。插件设置里把 Site 改成 `http://localhost:8787` 就能对它发布。

Put a made-up `NOTES_TOKEN` (32+ characters) in `.dev.vars`, then
`npm run build && npm run preview`. Wrangler simulates R2 locally, empty to
begin with. Set the plugin's Site to `http://localhost:8787` to publish to it.
