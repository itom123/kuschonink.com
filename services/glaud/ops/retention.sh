#!/usr/bin/env bash
# Glaud app retention. Logs counts only (never file names, ids or paths of user data).
#   retention.sh [--dry-run]     (also DRY_RUN=1)
# Deletes:
#   1. job source/ files whose ctime is older than GLAUD_SOURCE_RETENTION_DAYS (jobs that are done or failed only)
#   2. Bot API media older than 2 days, only inside media subdirs (never binlogs, never the session db),
#      plus files older than 1 day in the Bot API temp dir
#   3. leftover engine work/ dirs older than 1 day (not while a queue/.work claim exists for the job)
set -u
DRY=${DRY_RUN:-0}
[ "${1:-}" = "--dry-run" ] && DRY=1

# Settings: environment first (systemd EnvironmentFile), else parse config.env ourselves (no sourcing, no eval).
CONF=${GLAUD_CONFIG:-$HOME/.config/glaud-app/config.env}
getcfg() {  # getcfg KEY DEFAULT
  local v=${!1:-}
  if [ -z "$v" ] && [ -r "$CONF" ]; then v=$(sed -n "s/^$1=//p" "$CONF" | tail -1); fi
  v=${v:-$2}; v=${v%\"}; v=${v#\"}
  case $v in "~/"*) v=$HOME/${v#"~/"};; esac
  printf '%s' "$v"
}
DATA=$(getcfg GLAUD_DATA "$HOME/glaud-app/data")
TGAPI=$(getcfg GLAUD_TGAPI_DIR "$HOME/glaud-app/tgapi")
TGTMP=$HOME/glaud-app/tgapi-tmp
DAYS=$(getcfg GLAUD_SOURCE_RETENTION_DAYS 7)
if ! [[ $DAYS =~ ^[0-9]+$ ]] || [ "$DAYS" -lt 1 ]; then DAYS=7; fi
case $DATA in /*) ;; *) echo "retention: GLAUD_DATA is not absolute, refusing"; exit 2;; esac
if [ ! -d "$DATA/users" ] && [ ! -d "$TGAPI" ]; then echo "retention: nothing to do (no data dirs yet)"; exit 0; fi

count() { wc -l | tr -d ' '; }
# Prints one dot per matching file (names are never shown) and deletes unless dry-run.
sweep_files() {  # sweep_files <dir> <find-test-args...>
  local dir=$1; shift
  if [ "$DRY" = 1 ]; then
    find -P "$dir" -xdev -type f "$@" -printf '.\n' 2>/dev/null | count
  else
    find -P "$dir" -xdev -type f "$@" -printf '.\n' -delete 2>/dev/null | count
  fi
}

# 1. job sources
src=0
if [ -d "$DATA/users" ]; then
  for sdir in "$DATA"/users/*/jobs/*/source; do
    if [ ! -d "$sdir" ] || [ -L "$sdir" ]; then continue; fi
    jdir=${sdir%/source}
    grep -q '"status": "\(done\|failed\)"' "$jdir/meta.json" 2>/dev/null || continue
    n=$(sweep_files "$sdir" ! -newerct "${RETENTION_TEST_SRC_AGE:-$DAYS days ago}")
    src=$((src + n))
  done
fi

# 2. Bot API media (media subdirs sit two levels below the tgapi dir: <bot-hash>/<subdir>)
media=0
if [ -d "$TGAPI" ]; then
  for s in documents music photos videos voice video_notes animations stickers thumbnails temp; do
    while IFS= read -r -d '' d; do
      n=$(sweep_files "$d" -mtime +2)
      media=$((media + n))
    done < <(find -P "$TGAPI" -mindepth 2 -maxdepth 2 -type d -name "$s" -print0 2>/dev/null)
  done
fi
tmp=0
if [ -d "$TGTMP" ]; then tmp=$(sweep_files "$TGTMP" -mtime +1); fi

# 3. leftover engine work dirs
work=0
if [ -d "$DATA/users" ]; then
  for wdir in "$DATA"/users/*/jobs/*/work; do
    if [ ! -d "$wdir" ] || [ -L "$wdir" ]; then continue; fi
    # the dir itself or anything inside touched in the last day: the engine may still use it
    [ -n "$(find -P "$wdir" -xdev -newermt '1 day ago' -print -quit 2>/dev/null)" ] && continue
    jid=$(basename "$(dirname "$wdir")")
    compgen -G "$DATA/queue/.work/*-$jid.*.json" >/dev/null && continue
    if [ "$DRY" != 1 ]; then rm -rf --one-file-system -- "$wdir" 2>/dev/null; fi
    work=$((work + 1))
  done
fi

mode=deleted
if [ "$DRY" != 1 ]; then
  GLAUD_DATA="$DATA" python3 "$(dirname "$0")/../app/glaud_web.py" --cleanup-uploads || exit 2
fi
[ "$DRY" = 1 ] && mode="would delete"
echo "retention: $mode source_files=$src bot_media_files=$media bot_tmp_files=$tmp work_dirs=$work (source_days=$DAYS)"
