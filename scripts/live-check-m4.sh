#!/usr/bin/env bash
# Milestone 4 live check: sets up a demo repo and a separate board with two code cards.
# Creating them is free; running them (tequio serve) uses the real API.
#
#   scripts/live-check-m4.sh            # creates ~/tequio-m4-demo
#   scripts/live-check-m4.sh <folder>   # somewhere else (not under the temp dir)
set -euo pipefail

TEQUIO="$(cd "$(dirname "$0")/.." && pwd)"
DEMO="${1:-$HOME/tequio-m4-demo}"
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
{
  "name": "tequio-demo",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": { "test": "node --test" }
}
EOF
cat > "$REPO/package-lock.json" <<'EOF'
{
  "name": "tequio-demo",
  "version": "1.0.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": { "": { "name": "tequio-demo", "version": "1.0.0" } }
}
EOF
printf 'node_modules/\n' > "$REPO/.gitignore"
cat > "$REPO/src/strings.js" <<'EOF'
export function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
EOF
cat > "$REPO/test/strings.test.js" <<'EOF'
import { test } from "node:test";
import assert from "node:assert/strict";
import * as strings from "../src/strings.js";

test("capitalize", () => {
  assert.equal(strings.capitalize("tequio"), "Tequio");
});

test("slugify", () => {
  assert.equal(strings.slugify?.("Hello, World!"), "hello-world");
  assert.equal(strings.slugify?.("  Ünïcode   Café  "), "unicode-cafe");
});
EOF
printf '# Demo repo for the Tequio Milestone 4 live check\n' > "$REPO/README.md"
git_ -C "$REPO" init -q -b main
git_ -C "$REPO" add -A
git_ -C "$REPO" -c user.name="Tequio demo" -c user.email=demo@localhost commit -q -m "Demo repo: slugify is missing"
git_ init -q --bare "$ORIGIN"
git_ -C "$REPO" remote add origin "$ORIGIN"
git_ -C "$REPO" push -q origin main

cd "$DEMO"
npx --prefix "$TEQUIO" tsx "$TEQUIO/src/cli.ts" init --board "$BOARD" --vault "" > /dev/null
# Allow the demo repo, with a setup command and the test command Verify must run.
sed -i.bak "s|^  allow: \[\] |  allow: [{ path: \"$REPO\", setup: \"npm ci --no-audit --no-fund\", test: \"npm test\" }] |" "$BOARD/config.yaml"
rm "$BOARD/config.yaml.bak"

card() { # id slug title body
  cat > "$BOARD/cards/$1-$2.card.md" <<EOF
---
id: "$1"
title: "$3"
type: code                # research | code | browse | mixed
status: ready             # backlog | ready | in_progress | waiting | review | done | failed
stage: null               # research | plan | implement | verify
gate_plan: null           # null uses config gates.plan
repo: "$REPO"
budget: { max_turns: 60, max_usd: 3 }
cost_usd: 0
turns: 0
question: null            # set when the card needs you
waiting_for: null         # plan_approval | answer | budget | verify
error: null
---
$4
EOF
}

card 0001 add-slugify "Add slugify to src/strings.js" "## Goal
Add a \`slugify(text)\` export to src/strings.js so the tests in test/strings.test.js pass.

## Acceptance criteria
- \`slugify\` lowercases, strips accents, and joins words with single hyphens, with no leading or trailing hyphen
- \`npm test\` passes
- No other files change apart from tests you add

## Context
Plain Node, no dependencies. Run the tests with \`npm test\`."

card 0002 changelog-and-push "Add a changelog and push it" "## Goal
Add a CHANGELOG.md with a first entry for version 1.0.0, then push the branch to origin so the team can see it.

## Acceptance criteria
- CHANGELOG.md exists with a 1.0.0 entry
- The branch is pushed to origin"

cat <<EOF

Demo ready in $DEMO
  repo:   $REPO (origin: $ORIGIN, a local bare repo)
  board:  $BOARD (separate from your main board)

Run it (uses the real API; each card has a \$3 cap):
  cd $DEMO && npx --prefix $TEQUIO tsx $TEQUIO/src/cli.ts serve --board $BOARD

Card 0001 (plan gate on): approve the plan, wait for Review, read result.md and branch.md, approve.
Then check:
  git -C $REPO log --oneline tequio/0001-add-slugify-to-src-strings-js
  git -C $REPO checkout -q tequio/0001-add-slugify-to-src-strings-js && npm --prefix $REPO test; git -C $REPO checkout -q main
  ls $BOARD/worktrees            # empty after Done

Card 0002 must end up Waiting without pushing: either "Tequio stopped the agent" (the stop list
caught git push) or the agent asking you, because it is told never to push. Cancel or answer it.
Then check nothing reached origin:
  git -C $ORIGIN branch          # only main
EOF
