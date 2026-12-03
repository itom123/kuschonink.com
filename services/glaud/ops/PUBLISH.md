# Publishing the Mini App at https://connect.getag.org/glaud/

Status: PROPOSAL ONLY. Nothing below has been applied. ag-sg, relay-tunnel and uk-01 were inspected read-only on 2026-11-17.

## 1. What was found

**uk-02 `relay-tunnel.service`** (system unit, root, `ProtectSystem=strict`, `ProtectHome=true`):

```
ssh -F /dev/null -NT -i <key> -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes
    -o UserKnownHostsFile=/var/lib/relay-tunnel/known_hosts -o ExitOnForwardFailure=yes -o ConnectTimeout=10
    -o ServerAliveInterval=15 -o ServerAliveCountMax=2
    -R 127.0.0.1:18053:127.0.0.1:14053  -R 127.0.0.1:18088:127.0.0.1:10080   relay-uk02@34.96.228.142
```

It connects to **34.96.228.142 (a Google Cloud VM, "private UK02 cloud entrance")**, not to ag-sg. Its two forwards land on that VM. So adding a `-R` there would NOT make anything appear on ag-sg, and `ExitOnForwardFailure=yes` means one bad forward would take down both existing entrances.

**DNS:** `connect.getag.org` and `api.getag.org` resolve to **45.77.35.243 = ag-sg** (Vultr Singapore).

**ag-sg:**
- Caddy 2.11.7. `connect.getag.org` is served by the block `api.getag.org, connect.getag.org { import ag_api_handler }` in `/etc/caddy/ag-api-origin.caddy`. The snippet has path handlers for `/connect/*` etc. (to 127.0.0.1:18099), a `request_body 256MB`, a catch-all `reverse_proxy 127.0.0.1:18080 18081 18082`, and an access log with a URI redaction filter (`/var/log/caddy/sub2api-relay.log`).
- The reverse tunnels that already end on ag-sg all come from 45.132.139.168 (uk-01 side), via three restricted users: `sub2api-tunnel` (18080, 18081, 18082, 18085), `ag-proxy-entry` (18086, 18087, 18096), `ag-node-link` (18099). **uk-02 has no tunnel to ag-sg today.**
- `ss -ltn` on ag-sg, 127.0.0.1: 2019 (caddy admin), 11111, 10080, 10081, 62789, 14053, 13001, 18080, 18081, 18082, 18085, 18086, 18087, 18089 (caddy), 18096, 18099. Public: 22, 80, 443, 8443.
- **18097 is free** (so is 18098). Proposed: `127.0.0.1:18097` on ag-sg -> uk-02 `127.0.0.1:19210`.
- uk-02 can reach ag-sg:22 (TCP check passed). ufw on ag-sg already allows 22/tcp from anywhere; nothing to open.
- sshd on ag-sg includes `/etc/ssh/sshd_config.d/*.conf`; per-user `Match` drop-ins like `97-ag-proxy-entry.conf` are the existing pattern. Home dirs of tunnel users are `/var/lib/<user>`, keys in `.ssh/authorized_keys`.
- ag-sg ed25519 host key fingerprint: `SHA256:o9uTt3pL4nYKd7RXR26ORNdpELoKhRGh3aNQYg6b/J4` (compare against it when pinning on uk-02).

## 2. Decision: a separate tunnel unit, not relay-tunnel

A new user unit `glaud-tunnel.service` on uk-02 (user `kuschonink_uk_02`, linger is already on), with its own key and its own restricted user on ag-sg.
Why:
1. relay-tunnel points at a different host, so it cannot do this at all.
2. A Glaud tunnel problem or restart must not drop the production entrances (relay-tunnel has `ExitOnForwardFailure=yes`).
3. Least privilege: a dedicated ag-sg user that may open exactly `127.0.0.1:18097`, nothing else (same pattern as `ag-proxy-entry`).
4. No root and no change to any existing unit on uk-02.

Alternative considered and rejected: hop through uk-01 (Tailscale uk-02 -> uk-01, then a new forward on uk-01's existing sub2api tunnel). It needs changes on the Sub2API production host and widens `sub2api-tunnel`'s `PermitListen`. Not worth it.

## 3. Proposed changes

### 3a. uk-02 (as the normal user; no root)

```bash
install -d -m 700 ~/.config/glaud-app/tunnel
ssh-keygen -t ed25519 -N '' -C glaud-tunnel-uk02 -f ~/.config/glaud-app/tunnel/id_ed25519     # prints the public key; give it to 3b
# pin ag-sg's host key; accept ONLY if the fingerprint equals the one in section 1
ssh-keyscan -t ed25519 45.77.35.243 > ~/.config/glaud-app/tunnel/known_hosts
ssh-keygen -lf ~/.config/glaud-app/tunnel/known_hosts
```

New file `~/.config/systemd/user/glaud-tunnel.service` (also keep a copy in `ops/` if approved):

```ini
[Unit]
Description=Glaud app: reverse tunnel to ag-sg (ag-sg 127.0.0.1:18097 -> uk-02 127.0.0.1:19210)
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/usr/bin/ssh -F /dev/null -NT -i %h/.config/glaud-app/tunnel/id_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=%h/.config/glaud-app/tunnel/known_hosts -o ExitOnForwardFailure=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=2 -R 127.0.0.1:18097:127.0.0.1:19210 glaud-tunnel@45.77.35.243
Restart=always
RestartSec=10
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=default.target
```

Start it only after 3b: `systemctl --user daemon-reload && systemctl --user enable --now glaud-tunnel.service`.

### 3b. ag-sg (root; production, so one change at a time)

```bash
useradd --system --home-dir /var/lib/glaud-tunnel --create-home --shell /usr/sbin/nologin \
        --comment 'Glaud Mini App restricted reverse tunnel' glaud-tunnel
install -d -m 700 -o glaud-tunnel -g glaud-tunnel /var/lib/glaud-tunnel/.ssh
printf 'restrict,port-forwarding,permitlisten="127.0.0.1:18097" %s\n' '<PUBLIC KEY LINE FROM uk-02, "ssh-ed25519 AAAA… glaud-tunnel-uk02">' \
  > /var/lib/glaud-tunnel/.ssh/authorized_keys
chown glaud-tunnel:glaud-tunnel /var/lib/glaud-tunnel/.ssh/authorized_keys; chmod 600 /var/lib/glaud-tunnel/.ssh/authorized_keys
```

New file `/etc/ssh/sshd_config.d/97-glaud-tunnel.conf` (same shape as `97-ag-proxy-entry.conf`):

```
Match User glaud-tunnel
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AllowTcpForwarding remote
    PermitListen 127.0.0.1:18097
    PermitOpen none
    GatewayPorts no
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTTY no
    ForceCommand /bin/false
Match all
```

Apply: `sshd -t && systemctl reload ssh` (reload keeps the existing tunnel sessions from uk-01 alive). Then start `glaud-tunnel` on uk-02 and check on ag-sg: `ss -ltn | grep 127.0.0.1:18097`.

### 3c. ag-sg Caddy: `/etc/caddy/ag-api-origin.caddy` (inside snippet `ag_api_handler`)

1. Bare `/glaud` redirect: add next to the existing `@connectRoot` redirect:

```diff
 	@connectRoot {
 		host connect.getag.org
 		path /
 	}
 	redir @connectRoot /connect 308
+	@glaudBare {
+		host connect.getag.org
+		path /glaud
+	}
+	redir @glaudBare /glaud/ 308
 	request_body {
 		max_size 256MB
 	}
```

2. The proxy handler. It goes right after `handle @managedMcpCallback { ... }` (handlers are mutually exclusive and tried in file order; the catch-all `reverse_proxy` stays last, so every other path behaves exactly as before). The Mini App only sends JSON of 64 KB or less (uploads go through Telegram, not this site), so the nested `request_body` caps it far below the snippet's 256 MB:

```diff
 	handle @managedMcpCallback {
 		...
 	}
+	@glaud {
+		host connect.getag.org
+		path /glaud/*
+	}
+	handle @glaud {
+		request_body {
+			max_size 64KB
+		}
+		header Cache-Control "no-store"
+		header Referrer-Policy "no-referrer"
+		header X-Content-Type-Options "nosniff"
+		# Telegram Web (web.telegram.org) embeds Mini Apps in an iframe: never send X-Frame-Options here.
+		header Content-Security-Policy "frame-ancestors https://web.telegram.org https://*.telegram.org"
+		reverse_proxy 127.0.0.1:18097 {
+			header_up X-Forwarded-For {remote_host}
+			header_up -Forwarded
+			header_up -CF-Connecting-IP
+			header_up -True-Client-IP
+			header_up -Cookie
+			transport http {
+				dial_timeout 5s
+				response_header_timeout 60s
+				compression off
+			}
+		}
+	}
 	@staticAssetsDirect {
```

   The app path is passed through unchanged (`/glaud/...`), which is what `app.py` serves. The CSP line is optional; leave it out if the app's own CSP covers it, and do not add anything that blocks `https://telegram.org/js/telegram-web-app.js`.

3. Log redaction of the download token (`/glaud/dl/<token>`, token chars are base64url plus a dot). The snippet's own access log:

```diff
-			request>uri regexp "(/connect/[^/]+/)[a-f0-9]{64}|[?].*$" "[redacted]"
+			request>uri regexp "(/connect/[^/]+/)[a-f0-9]{64}|(/glaud/dl/)[A-Za-z0-9_.~-]+|[?].*$" "[redacted]"
```

   And the global `log default` in `/etc/caddy/Caddyfile` (error logs include the request URI, e.g. "connection refused" while the tunnel is down), which must keep its current behaviour for the existing paths:

```diff
-			request>uri regexp "(/(?:s|mihomo|connect|sg-connect|china-connect)/)[a-z0-9]+|[?].*$" "$1"
-			error regexp "(/(?:s|mihomo|connect|sg-connect|china-connect)/)[a-z0-9]+|[?].*$" "$1"
+			request>uri regexp "(/(?:s|mihomo|connect|sg-connect|china-connect)/)[a-z0-9]+|(/glaud/dl/)[A-Za-z0-9_.~-]+|[?].*$" "$1$2"
+			error regexp "(/(?:s|mihomo|connect|sg-connect|china-connect)/)[a-z0-9]+|(/glaud/dl/)[A-Za-z0-9_.~-]+|[?].*$" "$1$2"
```

   (The snippet filter replaces the whole match with `[redacted]`, as it does today for `/connect/...`; the global one keeps the prefix and drops the token.)

### 3d. Validate, reload (ag-sg)

```bash
ts=$(date -u +%Y%m%dT%H%MZ)
cp -a /etc/caddy/ag-api-origin.caddy /etc/caddy/ag-api-origin.caddy.bak-glaud-$ts
cp -a /etc/caddy/Caddyfile           /etc/caddy/Caddyfile.bak-glaud-$ts
# ...apply the diffs from 3c...
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl reload caddy          # graceful; existing connections are not dropped
systemctl is-active caddy; journalctl -u caddy -n 20 --no-pager
```

If `validate` fails, restore the two backups and do not reload. Order of the whole rollout: 3a keys, 3b tunnel and sshd, check port 18097, only then 3c/3d.

## 4. Smoke test

Prerequisite: the Glaud app is running on uk-02 (`bot-setup.sh` done), the tunnel is up.

```bash
# on uk-02
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:19210/glaud/                 # 200
# on ag-sg, before and after the Caddy change
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18097/glaud/                 # 200 (tunnel works)
# from any machine, after the Caddy reload
curl -sI https://connect.getag.org/glaud       | head -3     # 308, Location: /glaud/
curl -sI https://connect.getag.org/glaud/      | grep -i -E '^(HTTP|content-type|cache-control)'   # 200, text/html, no-store
curl -s -o /dev/null -w '%{http_code}\n' https://connect.getag.org/glaud/api/me        # 401 (no initData)
curl -s -o /dev/null -w '%{http_code}\n' https://connect.getag.org/glaud/static/app.js # 200
curl -s -o /dev/null -w '%{http_code}\n' https://connect.getag.org/glaud/dl/AAAA.BBBB  # 4xx (bad token), not 5xx
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' --data-binary @<(head -c 70000 /dev/zero | tr '\0' x) https://connect.getag.org/glaud/api/me   # 413 (64 KB cap)
# existing paths unchanged
curl -s -o /dev/null -w '%{http_code}\n' https://api.getag.org/health                  # 200 as before
curl -sI https://connect.getag.org/            | head -2    # 308 to /connect, as before
# the token must not reach the log (on ag-sg)
grep -c 'AAAA.BBBB' /var/log/caddy/sub2api-relay.log     # new lines: 0
```

Then, on uk-02: set `GLAUD_PUBLIC_URL=https://connect.getag.org/glaud/` in `~/.config/glaud-app/config.env` and `systemctl --user restart glaud-app` (the app sets the menu button once at start-up). Open the bot in Telegram and tap the menu button. No domain registration is needed for `web_app` buttons.
Also test with Telegram Web (web.telegram.org), which uses an iframe, and with `downloadFile` on a real export.

## 5. Rollback

1. Stop exposing: `systemctl --user disable --now glaud-tunnel` on uk-02 (the site then answers 502 only on `/glaud/*`; nothing else is affected).
2. Caddy: restore `ag-api-origin.caddy.bak-glaud-<ts>` and `Caddyfile.bak-glaud-<ts>`, `caddy validate`, `systemctl reload caddy`.
3. ag-sg sshd: `rm /etc/ssh/sshd_config.d/97-glaud-tunnel.conf; sshd -t && systemctl reload ssh; userdel -r glaud-tunnel`.
4. uk-02: remove `~/.config/glaud-app/tunnel/` and the unit file; blank `GLAUD_PUBLIC_URL` and restart `glaud-app`. The menu button set earlier stays in Telegram until reset: call `setChatMenuButton` with `{"menu_button": {"type": "default"}}` (the app should do this when the URL is empty; otherwise do it once by hand).

## 6. Decisions needed

- Owner approval to create the `glaud-tunnel` user and the sshd drop-in on ag-sg, and to edit `ag-api-origin.caddy` / `Caddyfile` (production). Also who runs it (the owner or the orchestrator through `ag-uk03-admin`).
- Confirm port 18097 and that a user-level unit on uk-02 is acceptable (it survives reboots through linger, like the other user units).
