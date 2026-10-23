import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board.js";

export function tempDir(prefix = "tequio-test-"): string {
  // realpath: on macOS the temp dir is behind the /var -> /private/var symlink.
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function tempBoard(): Board {
  const board = new Board(join(tempDir(), ".board"));
  board.init();
  return board;
}

/** The example card from the PRD, verbatim. */
export const PRD_CARD = `---
id: 0007
title: Compare vector databases for Distill
type: research          # research | code | browse | mixed
status: ready           # backlog | ready | in_progress | waiting | review | done | failed
stage: null             # research | plan | implement | verify
gate_plan: true         # overrides config default
repo: null              # code cards: path to the repo
budget: { max_turns: 60, max_usd: 5 }
cost_usd: 0
question: null          # set by the agent when it needs you
---
## Goal
Pick a vector DB for a ~2M chunk corpus, self-hosted on a Mac mini.

## Acceptance criteria
- Comparison of at least 4 options on latency, cost, ops effort
- A recommendation with the reasoning

## Context
Links, constraints, files.
`;

export function writeCard(board: Board, text = PRD_CARD, name = "0007-compare-vector-dbs.card.md"): string {
  const path = join(board.cardsDir, name);
  writeFileSync(path, text);
  return path;
}
