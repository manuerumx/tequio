#!/usr/bin/env bash
# Milestone 6 live check: a separate board with four research cards whose Research runs on OpenCode.
# Creating it is free. Running it: OpenCode stages are free; Plan, Implement and Verify run on Claude.
#
#   scripts/live-check-m6.sh            # creates ~/tequio-m6-demo
#   scripts/live-check-m6.sh <folder>   # somewhere else
set -euo pipefail

TEQUIO="$(cd "$(dirname "$0")/.." && pwd)"
DEMO="${1:-$HOME/tequio-m6-demo}"
if [ -e "$DEMO" ]; then
  echo "$DEMO already exists; remove it or pass another folder." >&2
  exit 1
fi
BOARD="$DEMO/.board"
mkdir -p "$DEMO"
cd "$DEMO"
npx --prefix "$TEQUIO" tsx "$TEQUIO/src/cli.ts" init --board "$BOARD" --vault "" > /dev/null

card() { # id slug model title body
  cat > "$BOARD/cards/$1-$2.card.md" <<EOF
---
id: "$1"
title: "$4"
type: research            # research | code | browse | mixed
status: ready             # backlog | ready | in_progress | waiting | review | done | failed
stage: null               # research | plan | implement | verify
gate_plan: false          # off for this check
repo: null
budget: { max_turns: 60, max_usd: 1.5 }
cost_usd: 0
turns: 0
question: null            # set when the card needs you
waiting_for: null         # plan_approval | answer | budget | verify | executor
error: null
stages: { research: { executor: opencode, model: $3 } }
---
$5
EOF
}

card 0001 mcp opencode/glm-5.3-flash-free "What is the Model Context Protocol?" "## Goal
Explain the Model Context Protocol (MCP) for a web developer.

## Acceptance criteria
- Three to five bullet points, each citing the official MCP site or specification
- Under 200 words"

card 0002 sqlite-wal opencode/deepseek-v4.1-flash-free "SQLite WAL vs rollback journal" "## Goal
Compare SQLite's WAL mode with the default rollback journal.

## Acceptance criteria
- At least three differences (concurrency, durability, files on disk), each citing sqlite.org
- A one-sentence recommendation for a single-user desktop app"

card 0003 http3 opencode/big-pickle "HTTP/2 vs HTTP/3" "## Goal
List the main differences between HTTP/2 and HTTP/3.

## Acceptance criteria
- At least three differences, each citing an RFC or another primary source
- Under 250 words"

card 0004 crdt opencode/flint-40b-free "What is a CRDT?" "## Goal
Explain CRDTs in one paragraph with one real-world example.

## Acceptance criteria
- One paragraph under 120 words, citing at least one source
- One named product that uses CRDTs"

cat <<EOF

Demo ready in $DEMO (a separate board; Research on OpenCode, everything else on Claude; \$1.50 cap per card).

Run it:
  cd $DEMO && npx --prefix $TEQUIO tsx $TEQUIO/src/cli.ts serve --board $BOARD

What to check:
- 0001 (GLM), 0002 (DeepSeek) and 0003 (Big Pickle): Research runs on OpenCode, the Log tab shows its tool calls,
  PROGRESS.md shows \$0.00 for Research, and the card reaches Review. If a free model fails instead, the card
  waits with "OpenCode failed": try Retry, then Run on Claude.
- 0004 uses opencode/flint-40b-free, which is NOT on opencode.models: it must wait at Research with
  "not on opencode.models". Press "Run on Claude": its Research reruns on Claude and the card continues.
- Compare: open 0001's Compare tab (or: tequio compare 1 --model opencode/deepseek-v4.1-flash-free --board $BOARD)
  and run it. compare.md shows both sides; Claude's half costs a few cents.
- Your own OpenCode is never used: nothing new under ~/.local/share/opencode, and $BOARD/opencode holds the sessions.
EOF
