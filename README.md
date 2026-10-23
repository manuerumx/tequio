# Tequio

A local kanban board whose cards are worked on by Claude Agent SDK sessions. See `Tequio — PRD v1.md` for the full spec.

**Status: Milestone 2, gates and recovery.** Research cards run Research → Plan → Implement → Verify from the CLI or a long-running dispatcher. They pause at the plan gate, for agent questions, at budget stops, after a failing Verify, and at Review. They survive restarts and crashes, and finished research is published to an Obsidian vault. All state lives in `.board/`. The web board, code cards, browser cards and OpenCode come in later milestones.

## Setup

Requires Node 20.19+.

```bash
npm install
cp .env.example .env   # then set TEQUIO_ANTHROPIC_API_KEY
npm run tequio -- init --vault ~/path/to/ObsidianVault   # or run init interactively; the vault is optional
```

Tequio reads only `TEQUIO_ANTHROPIC_API_KEY` and ignores any `ANTHROPIC_API_KEY` in your shell. Each agent session starts with a clean environment:

- `PATH`, `HOME`, the locale, that key passed as `ANTHROPIC_API_KEY`, and `CLAUDE_CONFIG_DIR=<board>/.claude`
- no `~/.claude` settings, CLAUDE.md, MCP servers, bundled skills or claude.ai login

A stage refuses to run if its session reports any other auth source. Session transcripts stay under `.board/.claude/`, so stopped stages can be resumed.

## Commands

```text
tequio init [--vault <path>]       create .board/ with config.yaml; set the notes vault
tequio new "<title>" [--ready]     create a card (edit its body afterwards)
tequio ready <id>                  backlog → ready
tequio run <id>                    run a ready card, or continue an in-progress one, until it stops
tequio dispatch                    watch the board and run cards as they become runnable
tequio show <id>                   state, spend, run files, recent progress, and the next command

tequio approve <id>                plan gate → implement · failed verify → review · review → done (+ publish)
tequio revise <id> "<changes>"     plan gate: redo the plan (same session) with your changes
tequio answer <id> "<text>"        answer the agent's question (resumes the same session)
tequio send-back <id> "<changes>"  review or failed verify → implement, with your comment
tequio budget <id> [--turns N] [--usd N]   change the budget; resumes a budget stop
tequio retry <id>                  failed → rerun the stage it stopped at
tequio reset <id>                  archive runs/<id> and put the card back in ready
```

Run them with `npm run tequio -- <command>` or `npx tsx src/cli.ts <command>`. Use `--board <path>` (or `TEQUIO_BOARD`) to pick a board other than `./.board`. `run` and `dispatch` take `--executor fake` for a free dry run.

## How a run works

- **One session per stage.** Each stage gets the card body, `PROGRESS.md`, the earlier stage outputs and any notes (verify findings, your feedback). It returns a structured answer (`src/stages/envelope.ts`). Tequio writes that answer to the stage file and appends its summary to `PROGRESS.md`. Every raw SDK message goes to `logs/<stage>.jsonl`.
- **Tools per stage** (`src/stages/definitions.ts`):
  - Research: web search, web fetch, read files
  - Plan: read files
  - Implement: Research's tools plus writes under `runs/<id>/work/`
  - Verify: read files

  Each session gets exactly these tools in `dontAsk` mode, with path rules scoped to the run folder. A `PreToolUse` hook also denies any path outside it.
- **State.** The card's frontmatter shows `status`, `stage`, `waiting_for` (`plan_approval | answer | budget | verify`) and `question`. `runs/<id>/state.json` holds what the dispatcher needs to continue:
  - the next step
  - why the card is waiting
  - session ids and totals
  - the attempt counters
- **Actions queue, runs execute.** `approve`, `answer` and the other actions record the next step and set the card to `in_progress`. `tequio run <id>`, or a running `tequio dispatch`, then continues it. That is the same path crash recovery uses.
- **Resuming.** Answers, plan revisions and budget raises continue the stopped stage's own session (SDK `resume`). If that session can't be found, the stage starts fresh with the question and answer (or the revision) in its prompt. A resumed session reports its cumulative cost, so Tequio adds only the difference since the last known total; turns are reported per call.
- **Gates.**
  - The plan gate is on by default (`gates.plan`), and `gate_plan` on a card overrides it. With the gate off, `plan.md` is still written.
  - Review is always on.
  - Verify runs fresh every time. A failure sends its findings back to Implement, up to `verify.max_retries` (default 2), then the card waits with `waiting_for: verify`.
- **Budget.** Each stage is capped at what's left of the card's `max_turns` and `max_usd`. A stop saves partial output to `<stage>.partial.md` and waits with `waiting_for: budget`. Raising the budget, with `tequio budget` or by editing the card, resumes the stage; the dispatcher notices edits to the card file. Costs are the SDK's client-side estimates. Keep a spend limit on the Console workspace as the outer cap. A stage that crashes partway may not have its spend recorded.
- **Recovery.** On startup, the dispatcher (and `tequio run`) continues any `in_progress` card that no live process holds, resuming the interrupted session when one was recorded. Ctrl-C or SIGTERM pauses the running stage, and it resumes next time.
- **Dispatcher.** Only one dispatcher runs per board (`.board/.dispatcher.lock`). It runs queued and recovered cards first, then Ready cards with the lowest id first, up to `concurrency` (default 1). It watches `cards/` and rescans every 5 s.
- **Publishing.** Approving a research card at Review writes two notes to `<notes.vault>/Tequio/`: `<id> <title>.md` (the result, linking to the research note) and `<id> <title> (research).md`. Each note has `card`, `title`, `type`, `date` and `tags` frontmatter. With no vault set, the card still finishes, and PROGRESS.md notes that publishing was skipped.

## Tests

```bash
npm test
npm run typecheck
```

Tests use `FakeExecutor` and scripted SDK streams; they never call the API. `test/setup.ts` removes the key from the environment and replaces the SDK's `query()` with one that throws.
