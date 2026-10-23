# Tequio

A local kanban board whose cards are worked on by Claude Agent SDK sessions. See `Tequio — PRD v1.md` for the full spec.

**Status: Milestone 1, the core loop with files only.** The CLI runs one research card through Research → Plan → Implement → Verify. All state and outputs are written to `.board/`. Gates, the web board, code cards, browser cards and OpenCode come in later milestones.

## Setup

Requires Node 20+.

```bash
npm install
cp .env.example .env   # then set TEQUIO_ANTHROPIC_API_KEY
```

Tequio reads only `TEQUIO_ANTHROPIC_API_KEY` and ignores any `ANTHROPIC_API_KEY` in your shell. Each agent session starts with a clean environment:

- `PATH`, `HOME`, the locale, that key passed as `ANTHROPIC_API_KEY`, and `CLAUDE_CONFIG_DIR=<board>/.claude`
- no `~/.claude` settings, CLAUDE.md, MCP servers or claude.ai login

A stage refuses to run if its session reports any other auth source.

## Commands

```text
tequio init                    create .board/ with config.yaml
tequio new "<title>" [--ready] create a card (edit its body afterwards)
tequio ready <id>              backlog → ready
tequio run <id>                run a ready card; --executor fake for a free dry run
tequio show <id>               state, spend, run files, recent progress
tequio reset <id>              archive runs/<id> and put the card back in ready
```

Run them with `npm run tequio -- <command>` or `npx tsx src/cli.ts <command>`. Use `--board <path>` (or `TEQUIO_BOARD`) to pick a board other than `./.board`.

## How a run works

- **One fresh session per stage.** Each stage gets the card body, `PROGRESS.md`, and the earlier stage outputs, and returns a structured answer (`src/stages/envelope.ts`). Tequio writes that answer to the stage file and appends its summary to `PROGRESS.md`. Every raw SDK message goes to `logs/<stage>.jsonl`.
- **Tools per stage** (`src/stages/definitions.ts`):
  - Research: web search, web fetch, read files
  - Plan: read files
  - Implement: Research's tools plus writes under `runs/<id>/work/`
  - Verify: read files

  Each session gets exactly these tools in `dontAsk` mode, with path rules scoped to the run folder. A `PreToolUse` hook also denies any path outside it.
- **Budget.** Each stage is capped at what's left of the card's `max_turns` and `max_usd`. When a cap is hit, the card moves to `waiting` with the reason in `question`, and any partial output is saved to `<stage>.partial.md`. Costs are the SDK's client-side estimates; keep a spend limit on the Console workspace as the outer cap.
- **Verify** is a separate session. If it fails, its findings go back to Implement, up to `verify.max_retries` times (default 2). After that the card moves to `waiting`. When Verify passes, the card moves to `review`.
- **Agent questions** (`needs_input`) move the card to `waiting`. Answering and resuming come in Milestone 2.
- **Ignored in Milestone 1:** `gate_plan`, and publishing to the notes vault, since cards stop at `review`.

## Tests

```bash
npm test
npm run typecheck
```

Tests use `FakeExecutor` and a scripted SDK stream; they never call the API. `test/setup.ts` removes the key from the environment and replaces the SDK's `query()` with one that throws.
