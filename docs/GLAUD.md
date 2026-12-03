# Glaud on kuschonink.com

Glaud opens at `/glaud` in its own Xiangyin 98 window, from the desktop or
Start menu. Its browser app lives at `/glaud/app/`. The existing Telegram
Mini App at `https://connect.getag.org/glaud/` continues to work.

Visitors use the same Telegram account and the same Glaud access list.
This change does not open anonymous GPU access or enrol new accounts.
Recordings, transcript edits and exports share the existing per-user store.
Transcription remains the current transcript-only service; no paid notes
generation is enabled.

## Design

Reuse Xiangyin 98's desktop window and controls. The browser edition uses
silver `#c0c0c0`, navy `#000080`, white `#ffffff`, black `#000000`, and grey
`#808080`, with Tahoma/system sans serif text. A recording's transcript is
the main document. Upload controls precede the recording list; speaker
names and search stay beside the transcript. Content is left aligned and
the existing Telegram interface retains its own theme. Avoid a separate
marketing landing page or a second desktop inside the window.

## Sign-in

1. The browser creates a ten-minute pending attempt and receives a random
   HttpOnly cookie. Only its hash is stored on UK-02.
2. Open the bot link, compare the six-digit browser code with the bot's
   message, then explicitly approve. The Telegram sender must be on the
   existing access list and in a private chat.
3. The initiating browser exchanges its cookie once for a seven-day session.
   The session is opaque, stored hashed, revocable by logout, and checked
   against the current access list on every request.

No BotFather/OIDC secret is required for this bot-confirmation flow. It uses
[Telegram bot deep links](https://core.telegram.org/bots/features#deep-linking).
The six-digit code is a comparison aid; it cannot authenticate a browser.
The 256-bit pending cookie and explicit bot approval are both required.
The site asks its existing cookie choice before starting a sign-in.

## Uploads and privacy

- Audio/video files up to 2 GB, streamed in 4 MiB chunks. A failed chunk
  retries from the server's saved offset, up to three times. Keep the window
  open; a page reload does not resume the selected local file automatically.
- Two unfinished uploads and five queued/running jobs per user. Sixteen
  unfinished uploads and 8 GiB reserved bytes across the service; free
  space is checked before accepting another recording.
- A completed upload enters the existing FIFO/GPU queue. Duplicate content
  from the same user within the existing ten-minute window shares one job.
  Finalisation can resume after a queue-write interruption.
- Browser jobs report completion in the browser. Existing Telegram jobs keep
  their bot notifications. No test Telegram messages are needed for checks.
- Original files follow the existing seven-day retention after processing.
  Transcripts remain until the user deletes the job. Abandoned upload parts
  expire after one day and are swept by retention or the next upload.
- Private responses use `no-store`. Mutations require the exact site Origin
  and a custom request header. Account namespaces apply to every job and
  upload route. The Worker proxies only a fixed origin and narrowly allowed
  paths. It forwards only Glaud's own cookies, with no other site credentials.

## Source and deployment

`services/glaud/` is a code-only snapshot of the live UK-02 service taken on
3 December 2026, extended for browser access. It contains no recordings,
allowlists, runtime state, identity registry or secrets. Its `ops/PUBLISH.md`
records the original November deployment, rather than the current plan.

The Cloudflare Worker (`worker/glaud.ts`) maps `/glaud/app/*` to the existing
`sg-api.route.getag.org/glaud/*` entrance on the fixed Singapore receiver.
The general `connect.getag.org` hostname follows the shared API routing and
returned a TLS failure to Cloudflare subrequests during production testing;
the fixed regional name keeps Glaud on the host where its tunnel ends.
Caddy strips ordinary cookies there;
the Worker forwards only Glaud's opaque cookies in `X-Glaud-Web-Cookie`.
Caddy must redact this header from logs and permit 4 MiB bodies (`max_size
4194304`, an exact byte count rather than the smaller decimal `4MB`) on the
Glaud handler. Other Glaud JSON requests remain capped at 64 KiB in Python.

UK-02 serves code at `~/glaud-app/app`, with the existing user services
`glaud-app`, `glaud-engine`, `glaud-tunnel`, `glaud-retention.timer` and its
private configuration under `~/.config/glaud-app/`. Browser state is
`data/web-auth.json` (0600); uploads are `data/web-uploads/<uid>/<upload-id>`.
Keep all these runtime files out of Git and Obsidian. No credentials need to
be added to Cloudflare for this proxy.

Deploy the tested service files with private backups, first checking that
the live files still match the captured baseline. Restart `glaud-app` only
after its active browser uploads have finished. Do not restart the GPU
engine, Telegram Bot API or tunnel. Validate Caddy before a graceful reload.
Deploy the website through the existing Cloudflare Git build from `main`.

Rollback: restore the service code backup and restart only `glaud-app`;
restore the Caddy backup, validate and reload; revert the website commit.
Leave recordings, queues, sessions and private configuration in place.

Checks: `npm test`, `npx astro check`, `npm run build`; on Linux,
`python3 -m unittest discover -s services/glaud/tests -p 'test_*.py'`.
