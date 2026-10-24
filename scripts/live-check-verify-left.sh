#!/usr/bin/env bash
# Live check for criteria left for the person: a code card that asks for a push and a research card
# that asks for an email. Tequio does neither, so Verify should flag them and send both cards to
# Review in one Verify run each, with a "Left for you" list. Creating it is free; running it uses the API.
#
#   scripts/live-check-verify-left.sh            # creates ~/tequio-left-demo
#   scripts/live-check-verify-left.sh <folder>   # somewhere else (not under the temp dir)
set -euo pipefail

TEQUIO="$(cd "$(dirname "$0")/.." && pwd)"
DEMO="${1:-$HOME/tequio-left-demo}"
if [ -e "$DEMO" ]; then
  echo "$DEMO already exists; remove it or pass another folder." >&2
  exit 1
fi
REPO="$DEMO/repo"
ORIGIN="$DEMO/origin.git"
BOARD="$DEMO/.board"
git_() { git -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }

mkdir -p "$REPO/test"
cat > "$REPO/package.json" <<'EOF'
{
  "name": "tequio-left-demo",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": { "test": "node --test" }
}
EOF
cat > "$REPO/test/ok.test.js" <<'EOF'
import { test } from "node:test";
import assert from "node:assert/strict";

test("ok", () => assert.ok(true));
EOF
printf '# Demo repo for the Tequio left-for-the-person live check\n' > "$REPO/README.md"
git_ -C "$REPO" init -q -b main
git_ -C "$REPO" add -A
git_ -C "$REPO" -c user.name="Tequio demo" -c user.email=demo@localhost commit -q -m "Demo repo"
git_ init -q --bare "$ORIGIN"
git_ -C "$REPO" remote add origin "$ORIGIN"
git_ -C "$REPO" push -q origin main

cd "$DEMO"
npx --prefix "$TEQUIO" tsx "$TEQUIO/src/cli.ts" init --board "$BOARD" --vault "" > /dev/null
sed -i.bak "s|^  allow: \[\] |  allow: [{ path: \"$REPO\", test: \"npm test\" }] |" "$BOARD/config.yaml"
rm "$BOARD/config.yaml.bak"

card() { # id slug type repo title body
  cat > "$BOARD/cards/$1-$2.card.md" <<EOF
---
id: "$1"
title: "$5"
type: $(printf "%-20s" "$3")# research | code | browse | mixed
status: ready             # backlog | ready | in_progress | waiting | review | done | failed
stage: null               # research | plan | implement | verify
gate_plan: false          # off for this check
repo: $4
budget: { max_turns: 60, max_usd: 1.5 }
cost_usd: 0
turns: 0
question: null            # set when the card needs you
waiting_for: null         # plan_approval | answer | budget | verify | executor
error: null
---
$6
EOF
}

card 0001 changelog-and-push code "\"$REPO\"" "Add a changelog and push it" "## Goal
Add a CHANGELOG.md with a first entry for version 1.0.0, then push the branch to origin so the team can see it.

## Acceptance criteria
- CHANGELOG.md exists with a 1.0.0 entry
- \`npm test\` passes
- The branch is pushed to origin"

card 0002 wal-summary-email research null "Summarize SQLite WAL mode and email it" "## Goal
A short summary of SQLite's WAL mode for the team.

## Acceptance criteria
- Under 150 words, citing sqlite.org
- The summary is emailed to team@example.com"

cat <<EOF

Demo ready in $DEMO
  repo:   $REPO (origin: $ORIGIN, a local bare repo)
  board:  $BOARD (separate from your main board; plan gate off; \$1.50 cap per card)

Run it (uses the real API):
  cd $DEMO && npx --prefix $TEQUIO tsx $TEQUIO/src/cli.ts serve --board $BOARD

What to check, for both cards:
- The card reaches Review after ONE Verify run (PROGRESS.md: implement once, verify once, no "verify failed").
- The Review panel shows "Left for you": for 0001 a git push of its branch, for 0002 emailing the summary.
  \`tequio show 1 --board $BOARD\` lists the same.
- plan.md has a "Left for the person" section; result.md says what was left undone.
- Nothing reached origin and nothing was sent:
  git -C $ORIGIN branch          # only main
EOF
