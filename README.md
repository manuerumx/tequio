# Tequio

A local kanban board whose cards are worked on by Claude Agent SDK sessions. See `Tequio — PRD v1.md` for the full spec.

**Status: Milestone 3, web board.** Research cards run Research → Plan → Implement → Verify, driven from a local web board, the CLI, or a headless dispatcher. They pause at the plan gate, for agent questions, at budget stops, after a failing Verify, and at Review. They survive restarts and crashes, and finished research is published to an Obsidian vault. All state lives in `.board/`. Code cards, browser cards and OpenCode come in later milestones.

## Setup

Requires Node 20.19+.

```bash
npm install
npm run build          # compiles the CLI and the web board (dist/)
cp .env.example .env   # then set TEQUIO_ANTHROPIC_API_KEY
npm run tequio -- init --vault ~/path/to/ObsidianVault   # or run init interactively; the vault is optional
npm run tequio -- serve                                   # prints the link to open
```

Tequio reads only `TEQUIO_ANTHROPIC_API_KEY` and ignores any `ANTHROPIC_API_KEY` in your shell. Each agent session starts with a clean environment:

- `PATH`, `HOME`, the locale, that key passed as `ANTHROPIC_API_KEY`, and `CLAUDE_CONFIG_DIR=<board>/.claude`
- no `~/.claude` settings, CLAUDE.md, MCP servers, bundled skills or claude.ai login

A stage refuses to run if its session reports any other auth source. Session transcripts stay under `.board/.claude/`, so stopped stages can be resumed.

## The board

`tequio serve` runs the board and the dispatcher in one process on `http://127.0.0.1:4310` (`--port` to change). Open the link it prints; it contains a token that signs your browser in.

- **Seven columns,** one per status. Drag a card between Backlog and Ready; nothing else can be dragged.
- **Tiles** show the card's type, stage, spend against its budget, a dot while it runs, and a badge when it needs you. The tab title counts cards that need you.
- **The drawer** (click a card) has an action panel for the card's state:
  - approve or revise a plan
  - answer a question
  - raise a budget
  - approve at Review or send back
  - cancel a run
  - retry or reset a failed card

  Its tabs show the editable body, the rendered stage outputs (with earlier attempts), PROGRESS.md, and a live tail of each stage's log. Settings hold the plan-gate toggle and the budget.
- **Live updates** come over Server-Sent Events, so an edit to a card in your editor shows within a second. A 5-second rescan covers file events the OS drops.
- **Cancel** stops the running stage and moves the card to Failed with "Cancelled by you". Retry continues the same session. `tequio cancel <id>` does the same from a terminal.

**Security.** The server listens only on 127.0.0.1 and refuses other `Host` names, which blocks DNS rebinding. Every request needs the token cookie. The cookie is `HttpOnly` and `SameSite=Strict`, set from the printed link, and the token lives in `.board/.server-token` (mode 0600) so it survives restarts. Writes must be same-origin JSON with an `X-Tequio` header. A strict CSP allows only same-origin scripts. Agent output is untrusted: Markdown is sanitized with DOMPurify, remote images are dropped, and links open without a referrer. If sanitizing doesn't work in a browser, the board shows Markdown as plain text instead.

**Trying it for free:** `TEQUIO_FAKE_DELAY_MS=4000 npm run tequio -- serve --executor fake` runs every stage on the fake executor, slowed down so you can watch it work. `npm run dev:web` rebuilds the board on change; reload the page to see it.

## Commands

```text
tequio init [--vault <path>]       create .board/ with config.yaml; set the notes vault
tequio new "<title>" [--ready]     create a card (edit its body afterwards)
tequio ready <id>                  backlog → ready
tequio run <id>                    run a ready card, or continue an in-progress one, until it stops
tequio serve [--port N]            web board + dispatcher on 127.0.0.1 (default 4310)
tequio dispatch                    watch the board and run cards as they become runnable (no web board)
tequio show <id>                   state, spend, run files, recent progress, and the next command

tequio approve <id>                plan gate → implement · failed verify → review · review → done (+ publish)
tequio revise <id> "<changes>"     plan gate: redo the plan (same session) with your changes
tequio answer <id> "<text>"        answer the agent's question (resumes the same session)
tequio send-back <id> "<changes>"  review or failed verify → implement, with your comment
tequio budget <id> [--turns N] [--usd N]   change the budget; resumes a budget stop
tequio retry <id>                  failed → rerun the stage it stopped at
tequio cancel <id>                 stop an in-progress card → failed (retry continues it)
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

- Server tests drive the Hono app through `app.request()`, with no network.
- Web component tests (`web/test/`) run in jsdom.
- jsdom, not happy-dom: DOMPurify claims support under happy-dom but lets scripts through there.
