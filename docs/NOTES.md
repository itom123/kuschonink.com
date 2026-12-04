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

在 Obsidian 里写好的笔记，用一个命令发布到 `kuschonink.com/n/<地址>`，像 Notion 的“分享到网页”一样：得到一个链接，发给谁都能打开。笔记在 Xiangyin 98 的**写字板**里打开：菜单、工具栏、格式栏、英寸标尺，和 Windows 98 的写字板一样；正文按 Word 97 的默认样式排版（第 4 节）。

- 发布、修改、撤回都**立刻生效**：不经过 GitHub，不重新构建网站。笔记和图片存在私有的 R2 存储桶 `kuschonink-notes` 里，只有 Worker 能读写。
- 默认**不公开列出**：只有拿到链接的人能看到（第 5 节）。

A note written in Obsidian is published with one command to
`kuschonink.com/n/<address>`, as Notion's "Share to web" does: you get a link
that anyone you send it to can open. It opens in **WordPad** on Xiangyin 98, with
Windows 98 WordPad's menus, toolbars and inch ruler, and the text set in Word
97's default styles (section 4).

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
5. 插件设置 → **Publishing key** 粘贴同一个 `NOTES_TOKEN` → **Check**。看到 “Connected” 就好了。密钥存在插件自己的设置文件 `data.json` 里，和其他插件的设置一样，会随 Remotely Save 同步（下面“多台设备”）。
6. **多台设备**：在每台设备的 Remotely Save 设置里打开 **Sync config dir**（同步配置文件夹）。之后整个 `.obsidian` 文件夹（插件、插件设置、启用了哪些插件）都会同步，这个插件和它的密钥也会到每台设备上，不用再装、再贴。第一次打开前，先在设置最完整的那台设备上同步一次，再在别的设备上打开。注意：现在的 WebDAV 没有设端到端密码，能读那台服务器的人也能读到这个密钥；可以在 Remotely Save 里加一个密码。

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
   **Check**. "Connected" means it works. The key is kept in the plugin's own
   settings file, `data.json`, like any plugin's settings, so Remotely Save
   carries it (below).
6. **Several devices**: turn on **Sync config dir** in Remotely Save's
   settings on each device. The whole `.obsidian` folder then syncs (plugins,
   their settings, which ones are on), so this plugin and its key reach every
   device with nothing to install or paste. Sync once from the device whose
   settings are the fullest before turning it on elsewhere. Your WebDAV store
   has no end-to-end password, so whoever can read that server can read the
   key; Remotely Save can add one.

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

| Obsidian | 网站上 On the site | 何时生效 When |
| --- | --- | --- |
| 标题、列表、表格、任务、脚注、删除线、代码 Headings, lists, tables, tasks, footnotes, strikethrough, code | 照常 As written | 立刻 At once |
| `$…$`、`$$…$$` 公式 Maths | Word 97 公式编辑器那样的 Times 字体公式（MathML）；`$5 and $10` 这样的金额仍是文字 Set in Times as Word 97's Equation Editor did (MathML); "$5 and $10" stays text | 立刻 At once |
| ` ```mermaid ` 图表 Diagrams | Word 97 绘图那样：白底黑线、Arial、直线连接；饼图用 16 色调色板 As a Word 97 drawing: black lines on white, Arial, straight connectors; charts in the 16-colour palette | 立刻 At once |
| ` ```js ` 等带语言的代码 Code with a language | Visual Basic 6 编辑器的颜色（关键字蓝、注释绿） Visual Basic 6's editor colours (keywords blue, comments green) | 立刻 At once |
| `> [!note] 标题` Callouts | Windows 98 分组框，带系统图标（信息、警告、错误、问号） A Windows 98 group box with the system icon (information, warning, error, question) | 立刻 At once |
| `> [!tip]-`、`> [!tip]+` 可折叠 Foldable callouts | 标题前有 Windows 98 树形视图的 +/- 框；`-` 开始时折起 The tree view's +/- box before the title; `-` starts folded | 立刻 At once |
| `==高亮==` Highlights | 荧光笔黄 Highlighter yellow | 立刻 At once |
| `#标签` Tags | 藏青色文字 Navy text | 立刻 At once |
| `![[图片.png]]`、`![](图片.png)`、`![[图片.png\|300]]`、`![说明\|300](图片.png)` Pictures | 和笔记一起上传；写了宽度就按宽度 Sent with the note, at the width given (PNG, JPEG, GIF, WebP, AVIF) | 发布时 On publishing |
| `![[影片.mp4]]`、`![[声音.mp3]]` Video and audio | 上传，成为播放器（MP4、WebM、MP3、M4A、WAV、OGG，每个文件最大 95 MB） Sent, as a player (each file up to 95 MB) | 发布时 On publishing |
| `[[文件.pdf]]` PDFs | 上传，成为链接 Sent, as a link | 发布时 On publishing |
| `[[另一篇笔记]]`、`[[另一篇笔记#标题]]` Links to notes | 那篇也发布了：链接（到那个标题）；没有：普通文字 A link (to that heading) if that note is published, else plain text | 发布时 On publishing |
| `[[#标题]]`、`[文字](#标题)` Links within the note | 跳到这篇里的那个标题 To that heading in this note | 发布时 On publishing |
| `![[另一篇笔记]]`、`![[笔记#标题]]`、`![[笔记#^块]]` Embedded notes | 那篇（或那一节、那一块）的内容放进一个“嵌入对象”框，最多三层，不会循环 Its content (or that section or block) in an embedded-object box, up to three deep, never in a loop | 发布时 On publishing |
| ` ```dataview ` 查询 Dataview queries | 用 Dataview 自己的接口算出结果，发布结果（表格、列表） Run through Dataview's own API; the results are published | 发布时 On publishing |
| ` ```dataviewjs ` | **不发布**（它运行代码；发布时会提示） Left out (it runs code); the plugin says so | 发布时 On publishing |
| `^[行内脚注]` Inline footnotes | 普通脚注 Ordinary footnotes | 发布时 On publishing |
| `%% 注释 %%`、`<!-- -->` Comments | **不发布** Left out | 发布时 On publishing |
| 属性（frontmatter） Properties | **不发布** Left out | 发布时 On publishing |
| `^块 id` Block ids | 去掉 Removed | 发布时 On publishing |
| HTML、Excalidraw、Canvas | 不支持：HTML 当作文字（安全起见），其余只显示名字 Not supported: HTML shows as text (for safety), the others by name | |

“立刻”的写法由网站在读者打开时处理，所以网站更新后，已经发布的笔记也立刻有效，不用重新发布。“发布时”的写法由插件处理，要用新插件重新发布一次。

"At once" means the site does it when a reader opens the note, so a site
update applies to notes already published, with nothing to republish. "On
publishing" means the plugin does it: publish the note again with the
current plugin.

- 页面标题是属性 `title`，没有就用文件名。笔记以一级标题开头时，不再另加标题。
- The page's title is the `title` property, else the file name. A note that
  starts with a level-1 heading gets no second one.

样子（`src/styles/apps.css` 的 `.wordpad`）：保留 Windows 98 写字板的窗口，正文采用 Word 97 的字体与配色。正文默认 Times New Roman 12 磅，行距 1.65；标题 Arial 粗体（第二级另加斜体）；开头的一级标题居中；链接是 Word 的蓝色，访问过变紫；高亮是荧光笔黄；表格是黑色细线网格；引用左右各缩进半英寸；代码是 Courier New；脚注上方有两英寸的分隔线。

大窗口中，白色纸张居中放在灰色工作区上，纸张最宽 768px，正文最宽 7 英寸（672px），标尺跟随实际正文边缘对齐。窗口内部宽度不超过 620px 时，自动收紧纸张边距，隐藏格式栏、标尺和不可用的工具按钮；按窗口宽度判断，所以缩小桌面窗口也有效。

工具栏的 A−、百分比和 A+ 可将文字调为 90%、100%、110%、125% 或 150%，正文重新换行，标题栏和工具栏不放大。宽窗口中的“阅读模式”隐藏格式栏和标尺；窄窗口已经使用这个紧凑布局。调整时尽量保留当前阅读段落的位置。同一个窗口切换笔记时保留阅读设置，不写入浏览器存储。打印仍只输出当前笔记，使用默认 12 磅字体，不带灰色工作区、纸张阴影和界面。新建、打开、保存等编辑按钮和“插入”“格式”菜单仍不可用：网上的笔记只能读。

The look (`.wordpad` in `src/styles/apps.css`): Windows 98 WordPad's window
around a document with Word 97's fonts and colours. Body in Times New
Roman 12 pt with 1.65 line spacing; headings in Arial bold (the second level also italic); an
opening level-1 heading is centred, as Word's Title style; Word's hyperlink
blue, purple once visited; highlighter yellow; plain black grid tables;
quotations half an inch in from both sides; code in Courier New; footnotes
under a two-inch rule.

In a large window, a white sheet sits in the centre of a grey workspace.
The sheet is at most 768px wide, with up to seven inches (672px) of text.
The ruler follows the actual text margins. When the inside of the window
is 620px wide or less, the margins shrink and the format bar, ruler and
unavailable toolbar buttons disappear. This follows the window's width,
including a small window on a large desktop.

A−, the percentage selector and A+ set text size to 90%, 100%, 110%, 125%
or 150%. Text reflows; the window frame and toolbar keep their size.
Reading mode hides the format bar and ruler in wider windows. Compact
windows already use that layout. Changing a setting keeps the current
passage in view where possible. Settings carry over between notes in the
same window, without writing to browser storage. Print uses the default
12 pt text and only the current note, without the workspace, sheet shadow
or interface. Editing buttons and the Insert and Format menus remain
unavailable: a published note is read, not edited.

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

### 管理员专用的文献文件命名工具 Administrator-only reference filenames

设有 `kuschonink-tool: reference-naming` 的纯文本笔记通过插件 0.4.0 发布到固定地址 `/n/reference-naming`。以 Administrator 身份登录，在管理工具文件夹打开“文献文件命名”。撤回这篇笔记也会关闭工具。普通笔记的发布方式照旧。

Publish a text note with the property `kuschonink-tool: reference-naming` using plugin 0.4.0 or later. After signing in as Administrator, open **Reference filenames** in the Administration folder. Publishing updates the instructions above the form. Withdrawing the note closes the tool and its extraction endpoint.

The Notes API uses `/v1/notes/reference-naming/owner` for this note. Its Markdown lives under `owner-notes/` in R2. The Worker checks the Administrator session before serving the form or accepting a citation. Both responses use `no-store`.

把书目记录、电子书文件名或引文粘贴到文本框，生成文件名后即可复制。只粘贴书名时，工具免费查询书目，匹配不明确时会提示补充 ISBN 或作者。格式混杂的记录可由站主的 AG 网关提取线索。中、日、韩文署名保留原文的姓和完整的名。

Paste one catalogue entry, ebook filename or citation and copy the resulting filename. The reader first tries the local parser. For a catalogue entry it uses the first credited author or editor, the work’s title and the year of the item being named. A dated compilation uses its compilation year. The title stays in its original language. Chinese, Japanese and Korean given names stay in full, and Latin-script given names use initials.

You can paste a book title on its own, including its subtitle. The Worker searches book catalogues for the author and year without using AG. If the catalogues cannot verify a match, add an ISBN or the author’s name in the same box. The Worker can also look up an ISBN, DOI, or title and author using Open Library and Crossref. Only the identifier or bibliographic search terms go to a catalogue. The result links to the record used. An Open Library first-publication year is labelled as such.

Local and catalogue-only matches use zero model tokens. When a paste needs AG, the tool makes a single request to `https://api.getag.org/v1/chat/completions` with up to 1,400 characters of cleaned metadata and a 250-token completion limit. It can use the extracted fields for catalogue lookup. The default model is `gpt-5.6-luna`. The result shows token counts when AG supplies them. The production key is a Worker secret named `NAMING_AG_KEY`. An optional `NAMING_AG_MODEL` variable selects another model available to that key.

| Path | What |
| --- | --- |
| `worker/notes.ts` | 读者的 `/n/<slug>` 和插件的 `/v1/notes/*`；Markdown → HTML（micromark：不允许原始 HTML 和危险链接）。Readers' pages and the plugin's API; Markdown to HTML (micromark: no raw HTML, no unsafe links) |
| `src/pages/n/shell.astro` | 每篇笔记套用的写字板页面（`/n/shell` 本身不对外）。The WordPad page each note is poured into (`/n/shell` itself is never served) |
| `src/scripts/notes.ts` | 读者浏览器里：写字板的菜单和“打印”、可折叠的标注框、Mermaid 图表、代码颜色（Mermaid 和 highlight.js 只在需要时加载）。In the reader's browser: WordPad's menus and Print, foldable callouts, Mermaid diagrams, code colours (Mermaid and highlight.js load only when needed) |
| `src/styles/apps.css` | `.wordpad`：写字板和 Word 97 的样式。WordPad and Word 97 styles |
| `obsidian-plugin/kuschonink-publish/` | Obsidian 插件（纯 JavaScript，不用构建）。The plugin (plain JavaScript, no build) |
| R2 `kuschonink-notes` | `notes/<slug>.json`（标题、Markdown、日期、图片列表），`files/<slug>/<hash>.<ext>` |

API（都要 `Authorization: Bearer <NOTES_TOKEN>`）All with the key:

- `GET /v1/notes`：已发布的笔记 Published notes
- `GET /v1/notes/<slug>`：一篇的信息 One note's details
- `PUT /v1/notes/<slug>/files/<hash>.<ext>`：上传文件 A picture, PDF, video or audio file (≤ 95 MB)
- `PUT /v1/notes/<slug>`：`{ title, markdown, listed, files }`，图片要先上传 Pictures first
- `DELETE /v1/notes/<slug>`：撤回 Withdraw

## 7. 在本机试 Trying it on your computer

`.dev.vars` 里加一个假的 `NOTES_TOKEN`（32 个字符以上），然后 `npm run build && npm run preview`。本机的 R2 是 Wrangler 模拟的，空的。插件设置里把 Site 改成 `http://localhost:8787` 就能对它发布。

Put a made-up `NOTES_TOKEN` (32+ characters) in `.dev.vars`, then
`npm run build && npm run preview`. Wrangler simulates R2 locally, empty to
begin with. Set the plugin's Site to `http://localhost:8787` to publish to it.
