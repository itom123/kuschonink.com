# Private Glaud

Glaud is an invitation-only recording workspace at `/glaud`, inside Xiangyin
98. It has no public desktop or Start menu entry, is excluded from the
sitemap, and carries `noindex`. Knowing the link grants no access.

## Members and sign-in

Invited members use an email sign-in code. Telegram is optional; the
website edition loads no Telegram SDK or other Telegram resource. Existing
Telegram members can still use the bot and Mini App.

The owner manages access in **Members**. Adding an email grants permission
but sends no invitation message; share the private link yourself. Existing
Telegram members can have an email linked to their existing account. An
established email cannot be replaced with someone else's address, which
would otherwise hand that person the old account's files.

The active group is capped at **three members** initially, preserving the
existing three accounts. Revoke access before adding another person. The
ClawHub allowlist sync timer is disabled: joining another ClawHub bot never
automatically admits someone to Glaud. Every request checks the current
private member registry, so revocation also blocks existing sessions.

Email codes have eight digits, expire after ten minutes, allow five guesses,
and are single-use and bound to the requesting browser. There is a 60-second
resend delay, six-code hourly limit per invited email, and an edge IP limit.
An unlisted address gets the same browser response but no email. A secure
HttpOnly cookie keeps a verified session for seven days; logout revokes it.

Cloudflare's existing Email Service binding sends from
`noreply@kuschonink.com`. The private Durable Object named `glaud-auth`, using
the existing Guard class/binding, holds hashed challenges and session tokens.
It generates and stores its signing key privately. Only its public key is
pinned on UK-02. The server verifies short-lived RSA-PSS identity proofs,
then checks membership; a caller-supplied identity header is never trusted.
No shared secret or Telegram bot key is copied into the website repository
or Cloudflare's environment. The owner inbox already configured on this
site is the initial email administrator.

## Files and preferences

- Original audio/video: removed **seven days after processing finishes**.
- Transcript, results and recording metadata: removed **30 days after
  processing finishes**. Download exports before then if you need them later.
- Abandoned uploads: removed after 24 hours without upload activity.
- Completed engine work: removed after a day if left behind.
- Existing Telegram Bot API cache: its previous two-day media cleanup remains.

The persistent account preferences are separate files: interface language,
preferred export format, and explicitly saved speaker-name suggestions.
Recording cleanup preserves these preferences and the member registry.
Suggestions do not identify or automatically label a voice in later files.
The personal recording archive, voice identities and fleet runner live
outside this service cleanup root and are never touched.

The hourly persistent systemd timer runs cleanup with non-blocking locks.
Active/queued jobs and active upload writes are skipped. Unknown timestamps
and unsafe paths are reported and preserved. Paths must resolve inside the
service data root; symlinks are not followed. A dry run changes no files.
The last recording cleanup receipt is `data/retention-last.json`.

Admission limits prevent storage growing unchecked between cleanups:
4 GiB per account, 16 GiB across the service, and 200 saved recordings per
account. Declared unfinished upload sizes reserve capacity. Files are up to
2 GiB, sent in 4 MiB chunks; at most two unfinished uploads and five queued
or processing recordings per member. One GiB of disk headroom is reserved.
The UI shows the member's own storage use and transcript expiry date.
These are application admission budgets; engine scratch can use additional
space while a recording is processing.

The service remains transcript-only. No paid notes generation is enabled.

## Runtime and maintenance

Source: `services/glaud/`; UK-02 runtime: `~/glaud-app/app/` and `ops/`.
Private configuration: `~/.config/glaud-app/config.env` and `secrets.env`.

Private data, never in Git or Obsidian:

```
data/members.json                   invitation list and account roles
data/users/<uid>/preferences.json    persistent preferences
data/users/<uid>/jobs/<job>/         expiring recordings and results
data/web-uploads/<uid>/<upload>/     temporary upload parts
data/web-auth.json                  legacy Telegram browser sessions
data/retention-last.json            aggregate recording-cleanup receipt
```

`ops/config.env.example` lists the policy keys. `GLAUD_ACCESS_MODE=invite-only`
makes `members.json` authoritative. `GLAUD_MEMBER_LIMIT=3` is the active cap;
the storage and retention limits have their own explicit settings. The
runtime already has the OS `cryptography` package used for email proofs.

The Worker proxies `/glaud/app/*` to the fixed Singapore receiver at
`sg-api.route.getag.org/glaud/*`. The shared `connect.getag.org` hostname is
kept for the original Telegram Mini App. Caddy strips ordinary cookies and
must redact both `X-Glaud-Web-Cookie` and `X-Glaud-Email-Proof` from logs.
Its Glaud body limit is exactly `4194304` bytes, matching a 4 MiB chunk.
Python still limits JSON bodies to 64 KiB. Browser responses use `no-store`;
mutations require the exact site Origin and a custom request header.

Bootstrap members once with `ops/bootstrap-members.py`, feeding its private
JSON input through stdin. It refuses to overwrite an existing registry.
Pin the PEM returned by `/glaud/app/api/auth/email/key` at
`~/.config/glaud-app/email-public-key.pem`; that endpoint contains no private
key. Set `GLAUD_EMAIL_PUBLIC_KEY` to that path. Public-key rotation requires
an explicit operator re-pin; the server never auto-trusts a replacement.

Deploy with private source/config/unit backups and baseline hash checks.
Restart only `glaud-app` when intake is idle; the engine and tunnels stay up.
Install the hourly retention timer, run the cleanup dry run first, inspect
its report, then enable it. Publish the website through the existing
Cloudflare Git build from `main`.

Checks: `npm test`, `npx astro check`, `npm run build`; on Linux,
`python3 -m unittest discover -s services/glaud/tests -p 'test_*.py'`.
The browser walkthrough exercises the real proxy, email-code handling,
Python signature verification, account isolation, preferences and exports
with a local mail stand-in. Production delivery is checked separately.

Rollback stops the new retention timer before restoring the previous code,
configuration and unit. Keep members, preferences and jobs in place. Files
already removed by the agreed retention policy cannot be restored by a
code rollback.

## Requests and website administration

The Glaud sign-in screen offers **Request access**. Applicants give a name,
email and optional reason, then verify that email. The verification code is
bound to the requesting browser and to the request flow; it cannot sign in
or create a member session. Pending applicants cannot use recordings.

The owner signs into the normal Xiangyin 98 desktop as Admin/Administrator
with the existing password and authenticator, then opens **Administration ▸
Glaud access requests**. No second Glaud login is needed. The queue supports
approval/rejection, approval-email retry, member linking/revocation and an
explicit active-member limit. The default remains three; it is never raised
automatically. The owner can choose 1–50 without changing the service storage
budgets. Approved applicants receive Glaud membership only, never website
administration or access to someone else's recordings.

Requests are private rows in `data/members.json`, committed atomically with
membership and capacity checks. Approval grants access before email is
sent. A delivery lease prevents concurrent duplicate sends; confirmed sends
are not repeated. If the provider outcome is uncertain, an explicit owner
retry may deliver again. Rejection sends no email. Verification and approval
emails use the existing MAIL_OUT binding. No new shared secret is installed.

The Worker checks the site admin session and signs a separately scoped,
60-second management proof. It binds method, target and SHA-256 of the exact
body. Public proxy routes never forward owner-management calls. Glaud pins
the same public key as before; passwords and authenticator secrets remain
only in the site's existing Cloudflare secrets. Request-verification proofs
can submit only the verified email's request, not perform management.

The hourly cleaner also expires request records after 90 days; membership,
account preferences and the existing audio/transcript policy are separate.
There are at most 1,000 request records, 1,000 minimal action audit entries,
and 128 historical member accounts. Raw delivery claims are never returned
by the administration overview. No request data is committed to Git.
