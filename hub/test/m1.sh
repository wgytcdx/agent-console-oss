#!/bin/sh
set -eu
hub=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
export HUB_HOME="$tmp"
nodebin="$hub/scripts/node22"
port=$("$nodebin" --input-type=module - "$tmp" "$hub" <<'JS'
import fs from 'node:fs'
import net from 'node:net'
import {randomBytes} from 'node:crypto'
const s=net.createServer(); await new Promise(r=>s.listen(0,'127.0.0.1',r))
const port=s.address().port; s.close()
fs.writeFileSync(process.argv[2]+'/config.json',JSON.stringify({port,token:randomBytes(32).toString('hex')}),{mode:0o600})
console.log(port)
JS
)
base="http://127.0.0.1:$port"
"$nodebin" "$hub/src/server.mjs" >"$tmp/service.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; rm -rf "$tmp"' EXIT
"$nodebin" -e "const fs=require('fs');fs.writeFileSync(process.env.HUB_HOME+'/auth','Authorization: Bearer '+JSON.parse(fs.readFileSync(process.env.HUB_HOME+'/config.json')).token,{mode:0o600})"
api() { curl --noproxy '*' -fsS -H @"$tmp/auth" -H 'Content-Type: application/json' "$@"; }
for i in $(seq 1 50); do if api "$base/tasks" >/dev/null 2>&1; then break; fi; sleep .1; done
test "$(curl --noproxy '*' -s -o /dev/null -w '%{http_code}' "$base/tasks")" = 401
id=$(api -d '{"title":"合成巡检","lead":"alice","acceptance_criteria":"确认收到"}' "$base/tasks" | "$nodebin" -p "JSON.parse(require('fs').readFileSync(0)).id")
api "$base/tasks/$id" >/dev/null
for action in assign dispatch submit review; do
  case "$action" in assign) data='{"assignee":"alice"}';; review) data='{"decision":"approve","note":"符合标准"}';; *) data='{}';; esac
  api -d "$data" "$base/tasks/$id/$action" | "$nodebin" -p "JSON.parse(require('fs').readFileSync(0)).status"
done
api "$base/tasks/$id/events" | "$nodebin" -e "let a=JSON.parse(require('fs').readFileSync(0));require('assert').equal(a.at(-1).event,'已通过');console.log('curl events='+a.length+', unauthenticated=401')"
api "$base/health"
echo
