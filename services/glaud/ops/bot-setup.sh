#!/usr/bin/env bash
# One-time go-live for the Glaud bot, run by the orchestrator AFTER ~/.config/glaud-app/secrets.env holds GLAUD_BOT_TOKEN.
#   bash bot-setup.sh [--no-enable] [--assume-logged-out]
#
#   1. cloud getMe, then logOut once (marker file ~/.config/glaud-app/botapi-logout.done; skipped when present).
#      A bot served by a local Bot API server must be logged out of Telegram's cloud first. After that the
#      cloud only takes the bot back about 10 minutes later (so rolling back to the cloud has a gap).
#   2. start glaud-tgapi, poll the local getMe until ok (up to 2 min).
#   3. start glaud-engine and glaud-app (enable --now unless --no-enable, so they survive a reboot).
#   4. bot profile in 7 languages (setMyCommands / setMyDescription / setMyShortDescription): zh is the default
#      (no language_code), plus explicit zh, en, ja, ko, fr, es, de. Failures here only warn.
#   --profile-only        run just step 4 against the local Bot API (the bot must already be served there) and exit
# The token is read inside python from secrets.env; it is never on a command line, in the environment of
# another process, or in the output. Output is only ok / username / error descriptions.
#   --assume-logged-out   write the marker without calling logOut (the bot was already logged out by hand)
set -euo pipefail
umask 077

ENABLE=enable
ASSUME=0
PROFILE_ONLY=0
for a in "$@"; do
  case $a in
    --no-enable) ENABLE=no;;
    --assume-logged-out) ASSUME=1;;
    --profile-only) PROFILE_ONLY=1;;
    *) echo "unknown option: $a"; exit 2;;
  esac
done
SECRETS=$HOME/.config/glaud-app/secrets.env
MARKER=$HOME/.config/glaud-app/botapi-logout.done
CONF=$HOME/.config/glaud-app/config.env
[ -r "$SECRETS" ] || { echo "error: $SECRETS missing"; exit 1; }

# python helper: mode = cloud | local ; prints one line, exit 0 only when ok
tg() {
  SECRETS=$SECRETS CONF=$CONF MARKER=$MARKER ASSUME=$ASSUME python3 -I - "$@" <<'PYEOF'
import json, os, sys, time, urllib.request, urllib.error

def parse(path):
    out = {}
    try:
        for line in open(path, encoding='utf-8'):
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                k, v = line.split('=', 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out

token = parse(os.environ['SECRETS']).get('GLAUD_BOT_TOKEN', '')
if not token:
    print('error: GLAUD_BOT_TOKEN missing in secrets.env'); sys.exit(1)
conf = parse(os.environ['CONF'])
local_root = (conf.get('GLAUD_BOTAPI_ROOT') or 'http://127.0.0.1:18090').rstrip('/')

def call(root, method, timeout=20, payload=None):
    """Returns (http_status, json_or_None). Never raises, never includes the URL (it contains the token)."""
    headers = {}
    data = b''
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(f'{root}/bot{token}/{method}', data=data, headers=headers, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode('utf-8', 'replace'))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode('utf-8', 'replace'))
        except Exception:
            return e.code, None
    except Exception as e:
        return 0, {'ok': False, 'description': 'network error (' + type(e).__name__ + ')'}

def describe(st, j):
    return (j or {}).get('description') or ('HTTP %s' % st)

PROFILE = {
    'zh': ('把录音、语音、视频或会议文件发给我，Glaud 会转写成文字并区分说话人。', '录音转写，区分说话人',
           [('jobs', '最近任务'), ('lang', '切换语言'), ('help', '查看帮助')]),
    'en': ('Glaud transcribes recordings. Send me a recording, voice message, video or meeting file and I will turn it into text and tell the speakers apart.',
           'Transcribe recordings, with speakers.', [('jobs', 'Recent jobs'), ('lang', 'Switch language'), ('help', 'Help')]),
    'ja': ('Glaudは録音を文字起こしします。録音、音声メッセージ、動画、会議ファイルを送ると、テキストにして話者を区別します。',
           '録音を話者付きで文字起こし', [('jobs', '最近のジョブ'), ('lang', '言語の切り替え'), ('help', 'ヘルプ')]),
    'ko': ('Glaud는 녹음을 전사해 드려요. 녹음, 음성 메시지, 동영상, 회의 파일을 보내 주시면 글로 옮기고 화자를 구분해요.',
           '화자를 구분해 녹음을 전사', [('jobs', '최근 작업'), ('lang', '언어 변경'), ('help', '도움말')]),
    'fr': ("Glaud transcrit vos enregistrements. Envoyez-moi un enregistrement, un message vocal, une vidéo ou un fichier de réunion : je le transforme en texte et je distingue les intervenants.",
           'Transcription avec intervenants', [('jobs', 'Tâches récentes'), ('lang', 'Changer de langue'), ('help', 'Aide')]),
    'es': ('Glaud transcribe grabaciones. Envíame una grabación, un mensaje de voz, un vídeo o un archivo de reunión y lo convertiré en texto distinguiendo a los hablantes.',
           'Transcribe grabaciones con hablantes', [('jobs', 'Tareas recientes'), ('lang', 'Cambiar de idioma'), ('help', 'Ayuda')]),
    'de': ('Glaud transkribiert Aufnahmen. Schick mir eine Aufnahme, Sprachnachricht, ein Video oder eine Besprechungsdatei, und ich mache daraus Text und trenne die Sprecher.',
           'Aufnahmen transkribieren, mit Sprechern', [('jobs', 'Letzte Aufträge'), ('lang', 'Sprache wechseln'), ('help', 'Hilfe')]),
}

mode = sys.argv[1]
if mode == 'profile':
    # zh is the default (no language_code, shown to every other Telegram language); then one set per language.
    bad = 0
    for code in [None] + list(PROFILE):
        desc, short, cmds = PROFILE[code or 'zh']
        extra = {'language_code': code} if code else {}
        for method, body in (('setMyCommands', {'commands': [{'command': c, 'description': d} for c, d in cmds]}),
                             ('setMyDescription', {'description': desc}),
                             ('setMyShortDescription', {'short_description': short})):
            st, j = call(local_root, method, payload=dict(body, **extra))
            if not (j and j.get('ok')):
                bad += 1
                print('profile %s %s: error: %s' % (code or 'default', method, describe(st, j)))
    print('profile: %s' % ('ok (8 sets: default + 7 languages)' if not bad else '%d call(s) failed' % bad))
    sys.exit(1 if bad else 0)
if mode == 'cloud':
    if os.path.exists(os.environ['MARKER']):
        print('cloud logOut: already done (marker present), skipped'); sys.exit(0)
    if os.environ.get('ASSUME') == '1':
        open(os.environ['MARKER'], 'w').write('assumed ' + time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()) + '\n')
        print('cloud logOut: marked as done (--assume-logged-out)'); sys.exit(0)
    st, j = call('https://api.telegram.org', 'getMe')
    if not (j and j.get('ok')):
        print('cloud getMe: error: ' + describe(st, j))
        print('hint: 401 can also mean the bot is already logged out of the cloud; then re-run with --assume-logged-out')
        sys.exit(1)
    print('cloud getMe: ok username=@%s' % j['result'].get('username'))
    st, j = call('https://api.telegram.org', 'logOut')
    if j and j.get('ok'):
        open(os.environ['MARKER'], 'w').write(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()) + '\n')
        print('cloud logOut: ok'); sys.exit(0)
    print('cloud logOut: error: ' + describe(st, j)); sys.exit(1)
if mode == 'local':
    st, j = call(local_root, 'getMe', timeout=15)
    if j and j.get('ok'):
        print('local getMe: ok username=@%s' % j['result'].get('username')); sys.exit(0)
    print('local getMe: error: ' + describe(st, j)); sys.exit(1)
PYEOF
}

if [ "$PROFILE_ONLY" = 1 ]; then
  echo "== step 4: bot profile (7 languages)"
  tg local && tg profile
  exit $?
fi

echo "== step 1: cloud"
tg cloud

echo "== step 2: glaud-tgapi"
systemctl --user daemon-reload
systemctl --user start glaud-tgapi.service
ok=0
for i in $(seq 1 24); do
  if out=$(tg local); then echo "$out"; ok=1; break; fi
  sleep 5
done
if [ "$ok" != 1 ]; then echo "$out"; echo "error: local Bot API did not serve the bot within 2 minutes; engine and app NOT started"; exit 1; fi

echo "== step 3: engine and app"
if [ "$ENABLE" = enable ]; then
  systemctl --user enable --now glaud-tgapi.service glaud-engine.service glaud-app.service
else
  systemctl --user start glaud-engine.service glaud-app.service
fi
sleep 3
for u in glaud-tgapi glaud-engine glaud-app; do printf '%s: %s\n' "$u" "$(systemctl --user is-active $u.service 2>&1 || true)"; done

echo "== step 4: bot profile (7 languages)"
tg profile || echo "warning: bot profile not fully set; re-run with --profile-only"
