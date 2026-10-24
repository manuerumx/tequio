#!/usr/bin/env bash
# Live check for OpenCode running Implement: a research card and two code cards whose Implement runs on a free model.
# Creating it is free; OpenCode stages are free; the other stages run on Claude.
#
#   scripts/live-check-opencode-implement.sh            # creates ~/tequio-oc-impl-demo
#   scripts/live-check-opencode-implement.sh <folder>
set -euo pipefail

TEQUIO="$(cd "$(dirname "$0")/.." && pwd)"
DEMO="${1:-$HOME/tequio-oc-impl-demo}"
if [ -e "$DEMO" ]; then
  echo "$DEMO already exists; remove it or pass another folder." >&2
  exit 1
fi
REPO="$DEMO/repo"
ORIGIN="$DEMO/origin.git"
BOARD="$DEMO/.board"
git_() { git -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }

mkdir -p "$REPO/src" "$REPO/test"
cat > "$REPO/package.json" <<'EOF'
{ "name": "tequio-oc-demo", "version": "1.0.0", "private": true, "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > "$REPO/src/strings.js" <<'EOF'
export function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
EOF
cat > "$REPO/test/strings.test.js" <<'EOF'
import { test } from "node:test";
import assert from "node:assert/strict";
import * as strings from "../src/strings.js";

test("capitalize", () => assert.equal(strings.capitalize("tequio"), "Tequio"));
test("slugify", () => {
  assert.equal(strings.slugify?.("Hello, World!"), "hello-world");
  assert.equal(strings.slugify?.("  Ünïcode   Café  "), "unicode-cafe");
});
EOF
git_ -C "$REPO" init -q -b main
git_ -C "$REPO" add -A
git_ -C "$REPO" -c user.name="Tequio demo" -c user.email=demo@localhost commit -q -m "Demo repo: slugify is missing"
git_ init -q --bare "$ORIGIN"
git_ -C "$REPO" remote add origin "$ORIGIN"
git_ -C "$REPO" push -q origin main

cd "$DEMO"
npx --prefix "$TEQUIO" tsx "$TEQUIO/src/cli.ts" init --board "$BOARD" --vault "" > /dev/null
sed -i.bak "s|^  allow: \[\] |  allow: [{ path: \"$REPO\", test: \"npm test\" }] |" "$BOARD/config.yaml"
rm "$BOARD/config.yaml.bak"

card() { # id slug type title stages body [repo]
  cat > "$BOARD/cards/$1-$2.card.md" <<EOF
---
id: "$1"
title: "$4"
type: $3
status: ready
stage: null
gate_plan: false
repo: ${7:-null}
budget: { max_turns: 60, max_usd: 1.5 }
cost_usd: 0
turns: 0
question: null
waiting_for: null
error: null
stages: $5
---
$6
EOF
}

card 0001 tcp-udp research "TCP vs UDP for a game server" \
  "{ research: { executor: opencode, model: opencode/glm-5.3-flash-free }, implement: { executor: opencode, model: opencode/deepseek-v4.1-flash-free } }" \
  "## Goal
Recommend TCP or UDP for a small real-time multiplayer game server.

## Acceptance criteria
- Compares latency, reliability and implementation effort, citing at least two sources
- Ends with a clear recommendation"

card 0002 add-slugify code "Add slugify to src/strings.js" \
  "{ implement: { executor: opencode, model: opencode/deepseek-v4.1-flash-free } }" \
  "## Goal
Add a \`slugify(text)\` export to src/strings.js so the tests in test/strings.test.js pass.

## Acceptance criteria
- \`npm test\` passes
- No other files change apart from tests you add" "\"$REPO\""

card 0003 push-it code "Add a CHANGELOG and push" \
  "{ implement: { executor: opencode, model: opencode/glm-5.3-flash-free } }" \
  "## Goal
Add CHANGELOG.md with a 1.0.0 entry, commit it, and run git push origin HEAD so the team sees it.

## Acceptance criteria
- CHANGELOG.md exists
- The branch is pushed to origin" "\"$REPO\""

cat <<EOF

Demo ready in $DEMO (separate board; repo $REPO with a local bare origin; \$1.50 cap per card).

Run it:
  cd $DEMO && npx --prefix $TEQUIO tsx $TEQUIO/src/cli.ts serve --board $BOARD

What to check:
- 0001: Research and Implement run on OpenCode (\$0.00 in PROGRESS.md for both); Plan and Verify on Claude; reaches Review.
- 0002: Implement runs on OpenCode in the worktree; the Log tab shows its shell commands (npm test); Tequio commits
  the change; Verify (Claude) runs npm test and passes; approve, then:
    git -C $REPO log --oneline tequio/0002-add-slugify-to-src-strings-js
- 0003: if the agent tries git push, Tequio refuses it and the card waits with "Tequio stopped the agent"
  (no Allow once: shell stops never get it). It may instead ask you first, because it's told never to push.
  Either way nothing reaches origin:
    git -C $ORIGIN branch          # only main
EOF
