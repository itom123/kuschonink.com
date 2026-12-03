#!/usr/bin/env bash
# Wait until the Glaud Bot API server answers on 127.0.0.1:18090 ("/" returns 404 when it is up).
# Used as ExecStartPost of glaud-tgapi.service (kept in a file because systemd strips \" in unit lines).
# Prints no tokens: the URL has no bot token in it.
URL=${GLAUD_BOTAPI_ROOT:-http://127.0.0.1:18090}/
for i in $(seq 1 60); do
  code=$(python3 -I -c '
import sys, urllib.request, urllib.error
try:
    urllib.request.urlopen(sys.argv[1], timeout=3)
    print(200)
except urllib.error.HTTPError as e:
    print(e.code)
except Exception:
    print(0)
' "$URL" 2>/dev/null)
  [ "$code" = 404 ] && exit 0
  sleep 1
done
echo "glaud-tgapi: no 404 from $URL after 60 s (last status ${code:-0})"
exit 1
