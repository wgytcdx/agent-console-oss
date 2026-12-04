#!/bin/sh
set -eu
umask 077
hub=$(cd "$(dirname "$0")/.." && pwd)
nodebin=$("$hub/scripts/node22" -p 'process.execPath')
dest="$HOME/Library/LaunchAgents/local.agent-console.hub.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$hub/logs"
touch "$hub/logs/service.log" "$hub/logs/service-error.log"
chmod 600 "$hub/logs/service.log" "$hub/logs/service-error.log"
python3 - "$hub" "$nodebin" "$dest" <<'PY'
import os, plistlib, sys, tempfile
hub, node, dest = sys.argv[1:]
with open(hub+'/scripts/console.plist','rb') as f: p=plistlib.load(f)
p.update(ProgramArguments=[node,hub+'/src/server.mjs'],WorkingDirectory=hub,StandardOutPath=hub+'/logs/service.log',StandardErrorPath=hub+'/logs/service-error.log')
with tempfile.NamedTemporaryFile(dir=os.path.dirname(dest),delete=False) as f:
    plistlib.dump(p,f)
os.replace(f.name,dest)
PY
plutil -lint "$dest"
domain="gui/$(id -u)"
label=local.agent-console.hub
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
fi
# bootout can return while launchd is still releasing the prior registration.
attempt=0
until result=$(launchctl bootstrap "$domain" "$dest" 2>&1); do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 10 ]; then echo "$result" >&2; exit 1; fi
  sleep 1
done
launchctl print "$domain/$label" | sed -n '/state =/p'
HUB_HOME="$hub" "$nodebin" "$hub/scripts/status.mjs" --wait
