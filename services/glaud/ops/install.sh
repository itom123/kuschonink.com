#!/usr/bin/env bash
# Install the Glaud app ops layer on uk-02 (idempotent; safe to re-run).
#   bash install.sh            run from a directory that holds the ops files (the source tree or ~/glaud-app/ops)
#
# Does:   create dirs (0700), copy ops files, install the user units, daemon-reload,
#         create config.env from the example only if missing, enable+start ONLY the two timers.
# Never:  creates or touches secrets.env; enables or starts glaud-tgapi / glaud-app / glaud-engine
#         (bot-setup.sh does that once the bot token exists); touches cells, the runner or relay-tunnel.
set -euo pipefail
umask 077

SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
APP=$HOME/glaud-app
CONF=$HOME/.config/glaud-app
UNITS=$HOME/.config/systemd/user

mkdir -p "$APP" "$CONF" "$UNITS"
for d in app ops data tgapi tgapi-tmp evidence; do mkdir -p "$APP/$d"; done
chmod 700 "$APP" "$CONF" "$APP"/{app,ops,data,tgapi,tgapi-tmp,evidence}

# ops files (skip when installing from the install location itself)
for f in "$SRC"/*; do
  [ -f "$f" ] || continue
  dst=$APP/ops/$(basename "$f")
  [ "$f" -ef "$dst" ] || cp -f "$f" "$dst"
done
chmod 700 "$APP"/ops/*.sh "$APP"/ops/*.py 2>/dev/null || true
chmod 600 "$APP"/ops/*.service "$APP"/ops/*.timer "$APP"/ops/*.example "$APP"/ops/*.md 2>/dev/null || true

# The shared contract is needed by allowlist-sync before the app is deployed; copy it only if absent
# (the orchestrator's deploy of app/ overwrites it with the same file).
if [ ! -f "$APP/app/glaud_common.py" ] && [ -f "$SRC/../app/glaud_common.py" ]; then
  cp "$SRC/../app/glaud_common.py" "$APP/app/glaud_common.py"
  chmod 600 "$APP/app/glaud_common.py"
fi

# units
for u in glaud-tgapi.service glaud-app.service glaud-engine.service \
         glaud-retention.service glaud-retention.timer \
         glaud-allowlist-sync.service glaud-allowlist-sync.timer; do
  install -m 644 "$APP/ops/$u" "$UNITS/$u"
done
systemctl --user daemon-reload

# config.env only if missing; secrets.env is never created here
if [ ! -f "$CONF/config.env" ]; then
  sed "s#=~/#=$HOME/#" "$APP/ops/config.env.example" > "$CONF/config.env"
  echo "created $CONF/config.env"
fi
chmod 600 "$CONF/config.env"
[ -f "$CONF/secrets.env" ] && chmod 600 "$CONF/secrets.env"
if [ ! -f "$APP/data/manual-allowlist.json" ]; then
  printf '{"users": []}\n' > "$APP/data/manual-allowlist.json"
fi

# timers only
systemctl --user enable --now glaud-allowlist-sync.timer glaud-retention.timer

echo "installed. timers:"
systemctl --user list-timers 'glaud-allowlist-sync.timer' 'glaud-retention.timer' --no-pager | sed -n '1,4p'
for u in glaud-tgapi glaud-app glaud-engine; do
  printf '%s: %s / %s\n' "$u" "$(systemctl --user is-enabled $u.service 2>&1 || true)" "$(systemctl --user is-active $u.service 2>&1 || true)"
done
