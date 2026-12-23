#!/bin/bash
# Holds pointsman to its promise: it never sends anything off the machine.
#
# `claude plugin validate` reads the hooks module as Claude Code will and lists every engine call it makes.
# Each call must be on the list below. None of them reaches the network, except $.model.fork, which sends
# keep warm's fixed one-line prompt to Claude on the person's own account; it is allowed from warmTick alone.
# A new kind of call fails this check until someone adds it here on purpose.
# The module, its lib files and the manifests must also name no web address.
#
# Run from anywhere: scripts/check-network.sh
set -euo pipefail
cd "$(dirname "$0")/.."

ALLOWED='
$.agent.list
$.clock.after
$.clock.now
$.clock.sleep
$.command.register
$.config.list
$.config.set
$.fs.exists
$.fs.list
$.fs.read
$.fs.remove
$.fs.rename
$.fs.stat
$.fs.write
$.model.fork
$.process.hookEnv
$.prompt.fill
$.session.cwd
$.session.id
$.session.info
$.session.load
$.session.model
$.session.surfaces
$.session.usage
$.session.version
$.state.get
$.state.set
$.store.delete
$.store.get
$.store.set
$.ui.ask
$.ui.close
$.ui.invalidate
$.ui.log
$.ui.open
$.ui.resolve
$.ui.status
$.ui.toast
'

report=$(claude plugin validate .claude-plugin/plugin.json 2>&1) || { echo "$report"; echo 'check-network: validate failed'; exit 1; }
calls=$(printf '%s\n' "$report" | grep -E 'register\.tsx calls:' || true)
if [ -z "$calls" ]; then
  echo 'check-network: validate listed no calls, so the module could not be read; refusing to pass'
  exit 1
fi

fail=0
for call in $(printf '%s\n' "$calls" | grep -oE '\$\.[A-Za-z]+\.[A-Za-z]+' | sort -u); do
  if ! printf '%s\n' "$ALLOWED" | grep -qxF "$call"; then
    echo "check-network: $call is not on the allowed list"
    fail=1
  fi
done

fork=$(printf '%s\n' "$calls" | grep -oE '\$\.model\.fork( \(via [^)]*\))?' | sort -u || true)
if [ -n "$fork" ] && [ "$fork" != '$.model.fork (via warmTick)' ]; then
  echo "check-network: \$.model.fork is called from somewhere other than warmTick: $fork"
  fail=1
fi

# Web addresses in code or manifests (the README and LICENSE may link out; they run nothing).
# Three are allowed, each exactly as written: the manifest's homepage and repository, which Claude Code shows
# in its plugin list, and the report's link to pointsman.ai, which is drawn and opened only by the person's click.
ALLOWED_URLS='
.claude-plugin/plugin.json:  "homepage": "https://pointsman.ai",
.claude-plugin/plugin.json:  "repository": "https://github.com/insummary/pointsman",
hooks/lib/report.ts:export const TEAM_AUDIT_URL = '\''https://pointsman.ai/?utm_source=pointsman-plugin&utm_medium=report'\''
'
if urls=$(grep -rnE 'https?://|wss?://' hooks types .claude-plugin/*.json --include='*.ts' --include='*.tsx' --include='*.json' 2>/dev/null \
    | sed -E 's/^([^:]+):[0-9]+:/\1:/' | grep -vxF "$ALLOWED_URLS" | grep -v '^$'); then
  echo 'check-network: web addresses found:'
  echo "$urls"
  fail=1
fi

if [ "$fail" -ne 0 ]; then exit 1; fi
echo 'check-network: no network calls (keep warm fork only, from warmTick)'
