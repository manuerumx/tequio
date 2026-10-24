#!/usr/bin/env bash
# Live check for draft pull requests. Needs an EMPTY GitHub repo you created for this (private is fine),
# and gh logged in. This script pushes main to it once; the PRs are opened from the board and the CLI.
# Running the cards uses the API (a few cents each, $1.50 cap).
#
#   scripts/live-check-pr.sh git@github.com:<you>/tequio-pr-demo.git            # creates ~/tequio-pr-demo
#   scripts/live-check-pr.sh git@github.com:<you>/tequio-pr-demo.git <folder>   # somewhere else
set -euo pipefail

URL="${1:-}"
if [ -z "$URL" ]; then
  echo "Pass the URL of an empty GitHub repo you created for this check." >&2
  exit 1
fi
TEQUIO="$(cd "$(dirname "$0")/.." && pwd)"
DEMO="${2:-$HOME/tequio-pr-demo}"
if [ -e "$DEMO" ]; then
  echo "$DEMO already exists; remove it or pass another folder." >&2
  exit 1
fi
SLUG="$(printf '%s' "$URL" | sed -E 's#^(git@|ssh://git@|https://)([^/:]+)[:/]##; s#\.git$##')"
if [ -n "$(git ls-remote --heads "$URL" 2>/dev/null)" ]; then
  echo "$URL already has branches; use an empty repo." >&2
  exit 1
fi
gh auth status > /dev/null

REPO="$DEMO/repo"
BOARD="$DEMO/.board"
mkdir -p "$REPO/test"
cat > "$REPO/package.json" <<'EOF'
{
  "name": "tequio-pr-demo",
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
printf '# Demo repo for the Tequio pull request live check\n' > "$REPO/README.md"
git -C "$REPO" init -q -b main
git -C "$REPO" add -A
git -C "$REPO" -c commit.gpgsign=false commit -q -m "Demo repo"
git -C "$REPO" remote add origin "$URL"
git -C "$REPO" push -q -u origin main

cd "$DEMO"
npx --prefix "$TEQUIO" tsx "$TEQUIO/src/cli.ts" init --board "$BOARD" --vault "" > /dev/null
sed -i.bak "s|^  allow: \[\] |  allow: [{ path: \"$REPO\", test: \"npm test\", pr: true }] |" "$BOARD/config.yaml"
rm "$BOARD/config.yaml.bak"

card() { # id slug title body
  cat > "$BOARD/cards/$1-$2.card.md" <<EOF
---
id: "$1"
title: "$3"
type: code                # research | code | browse | mixed
status: ready             # backlog | ready | in_progress | waiting | review | done | failed
stage: null               # research | plan | implement | verify
gate_plan: false          # off for this check
repo: "$REPO"
budget: { max_turns: 60, max_usd: 1.5 }
cost_usd: 0
turns: 0
question: null            # set when the card needs you
waiting_for: null         # plan_approval | answer | budget | verify | executor
error: null
---
$4
EOF
}

card 0001 contributing "Add a CONTRIBUTING.md" "## Goal
Add a short CONTRIBUTING.md that says how to run the tests.

## Acceptance criteria
- CONTRIBUTING.md exists and mentions \`npm test\`
- \`npm test\` passes
- The branch is pushed to origin"

card 0002 changelog "Add a CHANGELOG.md" "## Goal
Add a CHANGELOG.md with a first entry for version 1.0.0.

## Acceptance criteria
- CHANGELOG.md exists with a 1.0.0 entry
- \`npm test\` passes"

cat <<EOF

Demo ready in $DEMO
  repo:   $REPO (origin: $URL, main pushed)
  board:  $BOARD (separate board; plan gate off; pr: true for this repo; \$1.50 cap per card)

Run it (uses the real API):
  cd $DEMO && npx --prefix $TEQUIO tsx $TEQUIO/src/cli.ts serve --board $BOARD

0001, from the board: at Review it shows "Left for you: push". Click "Approve and open draft PR…", read the
preview (remote, branch, base, title, body), then "Push and open draft PR". The card goes to Done with the link,
and PROGRESS.md says the PR covers the push left for you.

0002, from the CLI: at Review, plain "Approve → Done" first. Then:
  npx --prefix $TEQUIO tsx $TEQUIO/src/cli.ts pr 2 --board $BOARD     # shows the preview, answer y

Check on GitHub:
  gh pr list --repo $SLUG --state open      # two drafts, one per card branch
  git ls-remote --heads $URL                # main and the two tequio/... branches, nothing else

Clean up when done (your call):
  gh repo delete $SLUG
  rm -rf $DEMO
EOF
