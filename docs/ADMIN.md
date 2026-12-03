# 管理模式 Admin mode

每一节先写中文，再写英文。Every section is in Chinese first, then English.

## 1. 是什么 What it is

普通访客在桌面登录窗口使用 **Guest**，无需密码。你可以把用户名改成 **Admin** 或 **Administrator**，
输入管理员密码和身份验证器验证码，在同一个桌面进入管理模式。已在浏览时，使用 **开始 ▸ 切换用户**。
密码和验证码仍由服务器（`worker/admin.ts`）检查。`/admin` 是管理工具文件夹，不再提供单独的登录表单。

Use **Guest** in the desktop log-on to browse without a password. Change the
name to **Admin** or **Administrator**, then enter your password and
authenticator code to manage the site on the same desktop. While browsing,
use **Start ▸ Switch User**. The server (`worker/admin.ts`) checks both
credentials. `/admin` is the tools folder; it has no separate log-on form.

管理模式下：

- 任务栏右下角出现一把钥匙，开始菜单里有 **管理**，名字显示 **Administrator**。
- **管理 ▸ 推荐**：导览推荐的队列（像 Outlook Express）：收录、拒绝、编辑、给推荐者发邮件、立即运行例程、立即发布、处理日志。
  在 Notion 里改状态也一样，两边总是一致（Notion 是唯一的数据来源）。
- 导览里：不用导览密码就能看到最完整的版本；**文件 ▸ 推荐队列…**；每个条目的详情里有 **编辑…**，直接保存进导览（提交到 `main`，构建时检查）。
- 图片可以照常保存：照片右键菜单里的 **图片另存为...** 和 **复制快捷方式**、图像查看器的 **保存**、浏览器自己的右键菜单和拖动都能用。访客都不行（见 `docs/DESKTOP.md` 的“Pictures can't be saved”）。
- **注销 Administrator…** 结束管理模式；**在所有地方注销** 让所有浏览器都退出。

In admin mode:

- A key appears in the taskbar tray, the Start menu has **Administration**,
  and the name shows as **Administrator**.
- **Administration ▸ Suggestions**: the Field Guide's suggestion queue (like
  Outlook Express): approve, refuse, edit, email the sender, run the routine
  now, publish now, and the processing log. Changing a status in Notion does
  the same: the two always agree (Notion is the one source of truth).
- In a guide: the fullest view without the guide's password; **File ▸
  Suggestions Queue…**; and **Edit…** in each entry's details, which saves
  straight into the guide (a commit to `main`, checked by the build).
- Pictures can be saved as before: **Save Picture As...** and **Copy
  Shortcut** in a photograph's menu, **Save** in the Image Viewer, the
  browser's own menu and dragging. Visitors can't (see "Pictures can't be
  saved" in `docs/DESKTOP.md`).
- **Log Off Administrator…** ends admin mode; **Log Off Everywhere** ends it
  in every browser.

## 2. 编辑网站 Editing the site

开始菜单 ▸ **编辑此页…** 用记事本打开最前面那个窗口所用的内容文件（`src/content` 里的 JSON）；管理文件夹里的
**网站文件** 列出所有可以编辑的文件。

- 保存（Ctrl+S）就是向 `main` 提交一次。构建检查通过后，大约一分钟网站更新；**更改记录** 显示网站是否已经换上
  每次更改（已上线、尚未上线、构建失败；GitHub 不让查时显示“—”）。构建失败时网站保持原样，直到修好。
- 保存前服务器会检查：只能改允许的文件（`src/content` 里的 JSON，`guides/access.json` 除外）；必须是有效的
  JSON；任何文字都不能含有可能运行代码的内容（`<script>`、`<iframe>`、`<style>`、`onclick=` 这类属性、
  `javascript:` 链接）；导览的文件还要通过导览自己的检查和敏感词检查。
- 你打开之后，如果别人（或发布程序）改过同一个文件，会先问你要不要覆盖。没保存的文字会留在这个标签页里，直到保存。
- **上传图片**：网站的图片放在 `src/assets/images/…`（构建时生成页面需要的各种尺寸）；导览条目的图片是
  `public/guides/<导览>/img/<编号>.jpg`。上传时去掉元数据；太大的图片先在浏览器里缩小。上传后会告诉你在页面里
  怎么写（例如 `projects/hanabi/new.jpg`）。
- **新建项目**：标题、地址（`/image/<地址>`）和第一张图片；一次提交同时建好项目文件、图片和它在首页上的位置。
- 需要 `GITHUB_TOKEN`，`main` 上的规则集也不能挡住直接提交（两样都见 [GUIDES.md 第 11.4 节](GUIDES.md#114-设置-settings)）。

Start menu ▸ **Edit This Page…** opens the content files behind the window in
front (the JSON in `src/content`) in Notepad; **Site Files** in the admin
folder lists every file you may edit.

- Save (Ctrl+S) is one commit to `main`. The site updates in about a minute,
  once the build has checked it; **Changes** shows whether the site runs each
  change yet (Live, Not live yet, Build failed; "—" when GitHub won't say).
  If a build fails, the site stays as it was until it is fixed.
- Before saving, the server checks: only allowed files (the JSON in
  `src/content`, except `guides/access.json`); valid JSON; no text that could
  run code (`<script>`, `<iframe>`, `<style>`, attributes such as
  `onclick=`, `javascript:` links); guide files must also pass the guide's
  own checks and the sensitive-word check.
- If someone (or the publisher) changed the same file after you opened it, it
  asks before overwriting. Unsaved text stays in this tab until you save.
- **Upload Picture**: the site's pictures go in `src/assets/images/…` (the
  build makes every size the pages need); a guide entry's picture is
  `public/guides/<guide>/img/<id>.jpg`. Metadata is removed, and large pictures
  are made smaller in the browser first. It tells you what to write in a page
  (for example `projects/hanabi/new.jpg`).
- **New Project**: a title, an address (`/image/<address>`) and a first
  picture; one commit makes the project's file, the picture and its place on the
  home page.
- It needs `GITHUB_TOKEN`, and a ruleset on `main` that lets it commit
  straight there (both in [GUIDES.md section 11.4](GUIDES.md#114-设置-settings)).

## 3. 第一次设置 Setting it up

在 Cloudflare（Workers & Pages ▸ kuschonink ▸ Settings ▸ Variables and Secrets）加这些 **Secret**：

In Cloudflare (Workers & Pages ▸ kuschonink ▸ Settings ▸ Variables and
Secrets), add these as **Secrets**:

| Secret | 是什么 What |
| --- | --- |
| `ADMIN_PASSWORD` | 管理员密码，至少 16 个字符（建议用密码管理器生成）An admin password of 16+ characters (let a password manager make one) |
| `ADMIN_TOTP_SECRET` | 身份验证器的密钥。在自己的电脑上运行 `node scripts/admin/totp.mjs`，把显示的密钥加进身份验证器应用，再把同一个密钥存成这个 secret。The authenticator key: run `node scripts/admin/totp.mjs` on your own computer, add the key it shows to your authenticator app, then save the same key as this secret |
| `ROUTINE_FIRE_URL`, `ROUTINE_TOKEN` | 云端例程的 API 触发器（地址和令牌），用于“批准后立即运行”和“立即运行”。The cloud routine's API trigger (address and token), for "run when approved" and Run Now |

两个都设了（密码够长、密钥正确）管理模式才会打开；否则 `/admin` 会说“尚未设置”。

Admin mode opens only when both of the first two are set (a long enough
password, a real key); otherwise `/admin` says it isn't set up.

预览（Worker Previews）里的管理模式能看到那个分支导览的完整内容，而预览链接是公开的：预览不要设
`ADMIN_PASSWORD` 和 `ADMIN_TOTP_SECRET`（这样预览里就没有管理模式）。万一要设，也绝不能用正式网站的值：推上去的每个分支
都会有预览，分支里的代码读得到它的 secret。
预览不发邮件，也不会启动云端例程。

In a preview (Worker Previews), admin mode shows the fullest view of that
branch's guides, and preview links are public: leave `ADMIN_PASSWORD` and
`ADMIN_TOTP_SECRET` unset for previews (admin is then off there). If you ever
set them, never use production's values: every pushed branch gets a preview,
and that branch's code can read its secrets. Previews send no emails and
never start the routine.

和推荐有关的设置（`NOTION_TOKEN`、`GITHUB_TOKEN`、发信）见 [GUIDES.md 第 11 节](GUIDES.md#11-读者推荐-suggestions)。
发给推荐者的邮件用 `MAIL_OUT`（只能从 `noreply@kuschonink.com` 发出，回复到 `hi@kuschonink.com`）。

Settings for suggestions (`NOTION_TOKEN`, `GITHUB_TOKEN`, email) are in
[GUIDES.md section 11](GUIDES.md#11-读者推荐-suggestions). Emails to people
who suggested something go through `MAIL_OUT` (only from
`noreply@kuschonink.com`, replies to `hi@kuschonink.com`).

`MAIL_OUT` 用的是 Cloudflare Email Sending（Workers 付费版的功能），kuschonink.com 要接入过（Email Service ▸
Email Sending ▸ Onboard Domain，它会在 `cf-bounce` 上加 MX、SPF 和 DKIM 记录，再加一条 `_dmarc`）。2026 年 11 月 7 日
查过，这些 DNS 记录都已经在了（`_dmarc` 也有，留着它），所以应该已经接入：在 Email Sending 里看一眼 kuschonink.com
是不是已接入就行。没接入时，**询问推荐者** 会说发不出去，什么都不会发出；接入以后再发一次。万一哪次部署因为
`MAIL_OUT` 失败，把 `wrangler.jsonc` 里 `MAIL_OUT` 那一项删掉：询问推荐者会说邮件尚未设置，别的都照常。

`MAIL_OUT` uses Cloudflare Email Sending (a Workers Paid feature), with
kuschonink.com onboarded (Email Service ▸ Email Sending ▸ Onboard Domain,
which adds MX, SPF and DKIM records on `cf-bounce` and a `_dmarc` record). On
7 November 2026 those DNS records were all there (`_dmarc` too: keep it), so
it should already be done: check that Email Sending lists kuschonink.com as
onboarded. Until it is, **Ask the Sender** says the email couldn't be sent,
and nothing goes out; send it again once it is. If a deploy ever fails on
`MAIL_OUT`, take the `MAIL_OUT` entry out of `wrangler.jsonc`: Ask the Sender
then says email isn't set up, and everything else works.

## 4. 安全 Safety

- **密码和验证码两样都要**；同一个验证码只能用一次。The password **and** the code; a code works once.
- 同一个地方错 10 次，锁一小时；各地加起来错太多次，所有人锁一小时（这时你也要等一小时）。
  Ten wrong tries from one place lock it for an hour; too many from everywhere at once lock everyone for an hour (you too).
- 登录保持 12 小时。cookie 只是一个随机编号（`HttpOnly`、`Secure`），服务器端（Guard）保存会话，所以 **注销** 和 **在所有地方注销** 立即生效。
  A log-on lasts 12 hours. The cookie is only a random id (`HttpOnly`, `Secure`); the session lives on the server (the Guard), so **Log Off** and **Log Off Everywhere** work at once.
- 管理模式的 cookie 需要访客同意使用 cookie（“全部允许”或“仅必要”）；还没同意时，按“确定”后顶部的信息栏会先问一次（用一般的措辞，公开的 Cookie 对话框里不提管理模式）。选“全部允许”或“仅必要”就会接着登录；关掉信息栏（×）就不登录，什么都不发出。
  Admin mode's cookies need the leave for cookies (Allow All or Necessary Only); without it, OK first asks once with the Information Bar (in its general wording: the public Cookies dialog never names admin mode). Allow All or Necessary Only goes on with the log-on; closing the bar (×) stops it, and nothing is sent.
- 每个管理请求都在服务器上检查：会话、来自本站（`Sec-Fetch-Site: same-origin`、`Origin`）、JSON。别的网站无法借你的浏览器操作。
  Every admin request is checked on the server: the session, that it comes from this site (`Sec-Fetch-Site: same-origin`, `Origin`), JSON. Another site can't act through your browser.
- 发邮件：浏览器只发“哪一条推荐”和正文；收件地址由服务器从 Notion（Contacts）里查，且只在对方同意时才发。同一封信不会发两次。
  Emails: the browser sends only which suggestion and the text; the server looks up the address in Notion (Contacts) and sends only with consent. The same email is never sent twice.
- 改条目：只改那份导览的 `items.json`（换级别时连带 `routes.json`、`events.json` 和图片），先过导览自己的检查；不能写某类读者不该看到的词。
  Editing an entry changes only that guide's `items.json` (and `routes.json`, `events.json` and the picture when the tier changes), after the guide's own check; no word an audience mustn't see.
- 怀疑密码泄露：在 Cloudflare 换掉 `ADMIN_PASSWORD`（或 `ADMIN_TOTP_SECRET`），然后在 `/admin` 用 **在所有地方注销**。
  If the password may have leaked: change `ADMIN_PASSWORD` (or `ADMIN_TOTP_SECRET`) in Cloudflare, then use **Log Off Everywhere** at `/admin`.

## 5. 本机测试 Trying it locally

`.dev.vars`（不进仓库）里放编出来的值（不要用真的）：

Made-up values in `.dev.vars` (gitignored; never the real ones):

```ini
ADMIN_PASSWORD=made-up admin password for local only
ADMIN_TOTP_SECRET=<a key from node scripts/admin/totp.mjs>
```

然后 `npm run build`、`npm run preview`，打开 `http://localhost:8787/admin`。

Then `npm run build`, `npm run preview`, and open
`http://localhost:8787/admin`.

## 6. 代码 The code

| 文件 File | 做什么 Does |
| --- | --- |
| `worker/admin.ts` | 登录、会话、队列、邮件、例程、日志、改条目 Log-on, sessions, the queue, email, the routine, the log, editing entries |
| `worker/guard.ts` | 会话、计数、锁（一个 Durable Object）Sessions, counters, locks (one Durable Object) |
| `worker/totp.ts` | 六位验证码（RFC 6238）Six-digit codes (RFC 6238) |
| `src/pages/admin/` | `/admin` 和 `/admin/suggestions`（空壳，数据都来自服务器）`/admin` and `/admin/suggestions` (empty shells; data comes from the server) |
| `src/scripts/admin/` | 登录、队列、桌面上的管理模式 The log-on, the queue, admin mode on the desktop |
| `src/scripts/guide/admin-edit.ts` | 导览里的“编辑…” Edit… in a guide |
| `worker/admin-files.ts`, `src/lib/admin-files.ts` | 编辑网站：哪些文件能改、页面用哪些文件、不能运行代码的检查、保存、图片、新项目、更改记录 Editing the site: which files may change, which files a page uses, the no-running-code check, saving, pictures, new projects, changes |
| `src/pages/admin/edit.astro`, `changes.astro`; `src/scripts/admin/editor.ts`, `changes.ts`, `site.ts`, `ui.ts` | 记事本、更改记录、上传图片和新建项目的对话框 Notepad, Changes, the Upload Picture and New Project dialogs |
| `src/styles/admin.css` | 样式 Styles |

## Glaud 使用申请 Glaud access requests

管理文件夹 ▸ **Glaud 使用申请**：查看待审核、已通过、未通过的申请；通过或拒绝；管理成员、绑定已有成员邮箱、停用访问和调整人数上限。
申请人先在 Glaud 登录页验证邮箱，待审核期间不能上传。通过仅授予 Glaud 使用权限，不授予网站管理权限。
通过时发送一封邮件；拒绝不发邮件。人数已满时，先停用成员或明确提高上限。默认保留原有三名成员和三人上限。

Administration ▸ **Glaud access requests** lists pending, approved and
rejected applications. Approve/reject, link an existing member's email,
revoke/restore access, and set the active-member limit (1–50). The initial
three accounts and three-member cap are preserved. Applicants verify their
email first; pending applicants cannot upload. Approval grants Glaud access
only. It emails the applicant; rejection sends no email. A full group needs
a revoked account or an explicit capacity increase before approval.

The Administration folder has a prominent **Glaud** shortcut above its tool
icons. **Start ▸ Glaud Access Requests** opens it directly from any window in
admin mode. Admin page navigation always fetches current HTML, including
when reopening the folder already on screen; it is not kept in the desktop's
page cache. After a deployment, refresh a tab that was already open once to
load the new desktop scripts. Direct address: `https://kuschonink.com/admin/glaud`.

On first use, cookie consent opens above the log-on rather than behind its
input shield. The log-on resumes only after that choice, and the server
still requires the password and authenticator code before showing tools.

An approval that cannot deliver email still grants access. The list shows
the delivery state and offers an explicit retry. Concurrent approvals and
repeated clicks do not duplicate accounts or repeat a confirmed delivery.
The Worker checks the site admin session, then signs a short-lived proof
bound to the exact backend action and body. Admin passwords and authenticator
secrets never go to Glaud. The private member registry remains authoritative.
All request records expire after 90 days; approved memberships and account
preferences remain. The last 1,000 aggregate action entries are bounded.
