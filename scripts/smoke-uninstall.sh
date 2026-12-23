#!/usr/bin/env bash
# Installs hearth on Windows the way a user does and takes it off again
# through its entry in the Windows settings (the quiet variant of
# "Uninstall", the same command line):
#
#   throwaway server -> install.ps1 with the built programs -> hearth setup
#   pairs, starts the background service, sets PATH, start menu and the
#   settings entry -> hearth init registers a project -> the settings entry
#   runs `hearth uninstall --yes` -> nothing of hearth is left: entry, PATH,
#   autostart, start menu, tokens, ~/.hearth, %LOCALAPPDATA%\hearth, the
#   programs, running processes, and the device on the server; the project
#   folder stays.
#
# Changes the real profile of the account it runs in, so it refuses to run
# outside CI (CI=true). Needs `cargo build -p hearth-cli -p hearth-app
# -p hearth-vmd` and `pnpm install` for the server. BIN=<folder> takes the
# programs from elsewhere. KEEP_LOGS=<folder> keeps the logs.
set -u
if [ "${CI:-}" != "true" ]; then
  echo "Only in CI: this installs and removes hearth in the real profile." >&2
  exit 2
fi
REPO="$(cd "$(dirname "$0")/.." && pwd)"
BIN="${BIN:-$REPO/target/debug}"
SERVER_PORT=8097
URL="http://127.0.0.1:$SERVER_PORT"
WORK="$(mktemp -d)"
unset HEARTH_HOME
export HEARTH_LANG=de
export HEARTH_TRAY_QUIET=1
J='Content-Type: application/json'
O="Origin: $URL"
PIDS=""
PROGRAMS="$(cygpath -u "$LOCALAPPDATA")/Programs/hearth"
H="$PROGRAMS/hearth.exe"
LINK="$(cygpath -u "$APPDATA")/Microsoft/Windows/Start Menu/Programs/Hearth.lnk"
ENTRY='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hearth'

failures=0
check() { # check <label> <command…>
  local label="$1"
  shift
  if "$@"; then
    echo "  ✓ $label"
  else
    echo "  ✗ $label"
    failures=$((failures + 1))
  fi
}
api() { # api <method> <path> [json]
  if [ $# -ge 3 ]; then
    curl -s -b "$WORK/cookies" -H "$J" -H "$O" -X "$1" -d "$3" "$URL$2"
  else
    curl -s -b "$WORK/cookies" -H "$O" -X "$1" "$URL$2"
  fi
}
wait_for() { # wait_for <seconds> <command…>
  local seconds="$1"
  shift
  for _ in $(seq $((seconds * 2))); do
    "$@" && return 0
    sleep 0.5
  done
  return 1
}
json() { # json <expression> (reads stdin)
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=JSON.parse(s);console.log(eval(process.argv[1]))})" "$1"
}
# PowerShell without quoting troubles: the script goes in encoded.
psx() { # psx <script>
  local script="\$ProgressPreference = 'SilentlyContinue'
$1"
  powershell.exe -NoProfile -NonInteractive -EncodedCommand "$(printf '%s' "$script" | iconv -t UTF-16LE | base64 -w0)" | tr -d '\r'
}
ps_true() { # ps_true <script printing True or False>
  [ "$(psx "$1")" = "True" ]
}
no() { # no <command…>: the command fails
  ! "$@"
}
entry() { ps_true "Test-Path '$ENTRY'"; }
in_path() { ps_true "[bool](((Get-ItemProperty 'HKCU:\\Environment').Path -split ';') -like '*\\Programs\\hearth')"; }
autostart() { ps_true "[bool]((Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').hearth)"; }
token() { ps_true "[bool](cmdkey /list | Select-String -SimpleMatch '$URL.hearth')"; }
running() { ps_true "[bool](Get-Process -Name 'hearth*' -ErrorAction SilentlyContinue)"; }
# The shortcut names the app's own icon (crates/hearth-app/build.rs).
link_icon() { ps_true "\$l = (New-Object -ComObject WScript.Shell).CreateShortcut('$(cygpath -w "$LINK")'); [Environment]::ExpandEnvironmentVariables(\$l.IconLocation) -eq (\$l.TargetPath + ',0')"; }
devices() { api GET /api/devices | json 'v.length'; }
online() { [ "$(api GET /api/devices | json 'v.length === 1 && v[0].online')" = "true" ]; }

cleanup() {
  [ -n "${KEEP_LOGS:-}" ] && mkdir -p "$KEEP_LOGS" && cp "$WORK"/*.log "$KEEP_LOGS"/ 2> /dev/null
  for pid in $PIDS; do kill "$pid" 2> /dev/null; done
  psx "Get-NetTCPConnection -LocalPort $SERVER_PORT -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id \$_.OwningProcess -Force }" > /dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "== Server"
(cd "$REPO/apps/server" && DATA_DIR="$WORK/server-data" PORT=$SERVER_PORT PUBLIC_URL="$URL" HEARTH_SETUP_CODE=SMOKE-UNINSTALL \
  exec node_modules/.bin/tsx src/index.ts > "$WORK/server.log" 2>&1) &
PIDS="$PIDS $!"
wait_for 60 curl -s -o /dev/null "$URL/api/health"
curl -s -c "$WORK/cookies" -H "$J" -H "$O" -H "x-hearth-setup-code: SMOKE-UNINSTALL" \
  -d '{"email":"uninstall@example.com","name":"Uninstall","password":"correct-horse-battery"}' \
  "$URL/api/auth/sign-up/email" > /dev/null

echo "== install.ps1"
mkdir -p "$WORK/stage"
for program in hearth.exe hearthd.exe hearth-vmd.exe hearth-app.exe; do
  cp "$BIN/$program" "$WORK/stage/"
done
cp "$REPO/scripts/install.ps1" "$WORK/stage/"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "$WORK/stage/install.ps1")" -NoSetup > "$WORK/install.log" 2>&1
check "Programme installiert" test -x "$H"

echo "== hearth setup"
"$H" setup --yes --server "$URL" > "$WORK/setup.log" 2>&1 &
SETUP=$!
wait_for 60 grep -qE '[A-Z2-9]{4}-[A-Z2-9]{4}' "$WORK/setup.log"
CODE=$(grep -oE '[A-Z2-9]{4}-[A-Z2-9]{4}' "$WORK/setup.log" | head -1)
api POST "/api/devices/pairing/$CODE" '{"approve":true}' > /dev/null
check "setup fertig" wait "$SETUP"
check "Eintrag in den Windows-Einstellungen" entry
check "PATH-Eintrag" in_path
check "Autostart" autostart
check "Startmenü-Eintrag" test -f "$LINK"
check "Startmenü-Eintrag mit dem Symbol der App" link_icon
check "Token gespeichert" token
check "Rechner beim Server online" wait_for 30 online
# A second run finds everything in place and leaves the shortcut alone.
"$H" setup --yes --server "$URL" > "$WORK/setup-again.log" 2>&1
check "zweites setup schreibt den Startmenü-Eintrag nicht neu" grep -q 'Hearth-App im Startmenü$' "$WORK/setup-again.log"

echo "== hearth init"
PROJECT="$WORK/projekt"
mkdir -p "$PROJECT" && cd "$PROJECT" || exit 1
git init -q -b main
git config user.name "Uninstall User"
git config user.email uninstall@example.com
echo "# projekt" > README.md && git add README.md && git commit -qm initial
"$H" init . smoke-uninstall > "$WORK/init.log" 2>&1
check "Projekt angelegt" test -f "$HOME/.hearth/projects/smoke-uninstall.toml"
cd "$WORK" || exit 1

echo "== Deinstallieren über den Eintrag in den Windows-Einstellungen"
# What the settings run: the quiet command line of the entry, split like
# Windows does (program in quotes, then the arguments).
psx "\$line = (Get-ItemProperty '$ENTRY').QuietUninstallString
if (\$line -notmatch '^\"([^\"]+)\"\\s*(.*)\$') { Write-Output \"bad entry: \$line\"; exit 9 }
\$p = Start-Process -FilePath \$Matches[1] -ArgumentList \$Matches[2] -Wait -PassThru -NoNewWindow
exit \$p.ExitCode" > "$WORK/uninstall.log" 2>&1
STATUS=$?
cat "$WORK/uninstall.log"
check "Deinstallieren ohne Fehler" test "$STATUS" -eq 0
check "Programmordner gelöscht" wait_for 20 no test -e "$PROGRAMS"
check "Eintrag in den Windows-Einstellungen entfernt" no entry
check "PATH-Eintrag entfernt" no in_path
check "Autostart entfernt" no autostart
check "Startmenü-Eintrag entfernt" no test -e "$LINK"
check "Token gelöscht" no token
check "kein hearth-Prozess" wait_for 10 no running
check "~/.hearth gelöscht" no test -e "$HOME/.hearth"
check "%LOCALAPPDATA%\\hearth gelöscht" no test -e "$(cygpath -u "$LOCALAPPDATA")/hearth"
check "Rechner beim Server entfernt" test "$(devices)" = "0"
check "Projektordner unverändert" test -f "$PROJECT/README.md" -a -d "$PROJECT/.git"

echo
if [ "$failures" -eq 0 ]; then
  echo "Alles grün."
else
  echo "$failures Prüfung(en) fehlgeschlagen."
  for log in "$WORK"/setup.log "$WORK"/init.log "$WORK"/install.log; do
    echo "--- $log"
    tail -40 "$log"
  done
  exit 1
fi
