# Tequio

A local kanban board whose cards are worked on by Claude Agent SDK sessions. See `Tequio — PRD v1.md` for the full spec.

**Status: Milestone 4, code cards.** Research and code cards run Research → Plan → Implement → Verify, driven from a local web board, the CLI, or a headless dispatcher. They pause at the plan gate, for agent questions, at budget stops, after a failing Verify, and at Review. They survive restarts and crashes. Finished research is published to an Obsidian vault. A code card works in its own git worktree, and its deliverable is a local branch that Tequio never pushes. All state lives in `.board/`. Browser cards and OpenCode come in later milestones.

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

## Code cards

A code card works on one repo, and the repo must be listed in `config.yaml`:

```yaml
repos:
  allow:
    - ~/Developer/notes-cli                  # just the path
    - path: ~/Developer/distill
      setup: npm ci                         # run once in each new worktree, before any agent edits
      test: npm test                        # the command Verify must run
```

Create one on the board (New card → Code), or with `tequio new "<title>" --type code --repo <path>`. Relative paths are relative to the folder that holds `.board/`.

- **Pick-up.** If the card's repo isn't on the list, or isn't a git repo with a commit, the card goes to Failed with the reason. Otherwise Tequio sets up the card's workspace:
  - a branch `tequio/<id>-<slug>`, started from the repo's current `HEAD`
  - a worktree at `.board/worktrees/<id>`
  - the repo's `setup` command, run in that worktree with the clean environment (no API key). Its output goes to `logs/setup.log`. Files it leaves that git doesn't ignore are never committed.
- **Stages.** Every stage works in the worktree. The run folder can be read but not written.
  - Research reads the code and the web.
  - Plan reads.
  - Implement edits the worktree and runs commands, and has no web access.
  - Verify runs the tests and checks each criterion against the diff. It must list the test commands it ran.
- **Commits.** After each Implement, Tequio commits the worktree to the card's branch: `<id>: <title> (implement attempt N)`, with a `Tequio-Card` trailer. It uses your git identity, or `Tequio <tequio@localhost>`. Git hooks are off and the commit is unsigned: a hook in the worktree is code the agent could have edited, and a signing prompt would stall an unattended run. `branch.md` in the run folder shows the commits, the files changed and the diff.
- **Verify can't change the code.** After Verify, Tequio puts the worktree back to the implemented commit. Ignored files, such as build output, stay.
- **Review.** Approve removes the worktree and keeps the branch; `PROGRESS.md` gives the merge command. Send back runs Implement again on the same branch. Reset removes the worktree and renames the branch to `…-reset-<time>`, so its commits are kept and the next run starts a fresh branch.

**Safety for code cards.** Shell commands run in the SDK's OS sandbox (Seatbelt on macOS):

- **Fail-closed.** If the sandbox can't start, the stage doesn't run. A command can't opt out of it.
- **Writes** go only to the worktree and temp. The repo's own branches, `HEAD`, index and `.git/info` are read-only, so only Tequio can move a branch.
- **No network.** Commands may bind localhost ports for tests.
- **Secrets are unreadable:** `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.claude`, the Keychains, Tequio's `.env`, the board's server token and session transcripts.
- **No credentials in the environment.** Shell commands get no API key or other credentials (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`).

On top of that, a stop list checks each command before it runs (`src/executors/safety.ts`). It looks inside `sh -c`, `eval`, `$(…)` and wrappers like `env`/`timeout`, and catches:

- `git push`, changes to remotes, and branch or tag deletes and switches
- `gh`, `curl`, `wget`, `ssh` and other network tools (requests to `localhost` are fine)
- publish and deploy commands
- `open`/`osascript`/mail
- deletes outside the worktree

A hit stops the stage before the command runs. The card goes to Waiting with "Tequio stopped the agent". Answer to let it continue without that action, or cancel the card. The stop list is an early warning that tells you what happened; the sandbox is the boundary. If the worktree leaves the card's branch, the card waits the same way until you switch it back.

## The board

`tequio serve` runs the board and the dispatcher in one process on `http://127.0.0.1:4310` (`--port` to change). Open the link it prints; it contains a token that signs your browser in.

- **Seven columns,** one per status. Drag a card between Backlog and Ready; nothing else can be dragged.
- **Tiles** show the card's type, stage, spend against its budget, a dot while it runs, and a badge when it needs you. Code cards also show their repo and branch. The tab title counts cards that need you.
- **The drawer** (click a card) has an action panel for the card's state:
  - approve or revise a plan
  - answer a question
  - raise a budget
  - approve at Review or send back
  - cancel a run
  - retry or reset a failed card

  Its tabs show the editable body, the rendered stage outputs (with `branch.md` and earlier attempts), PROGRESS.md, and a live tail of each stage's log. Settings hold the plan-gate toggle and the budget, plus a code card's repo while it's still in Backlog or Ready.
- **Live updates** come over Server-Sent Events, so an edit to a card in your editor shows within a second. A 5-second rescan covers file events the OS drops.
- **Cancel** stops the running stage and moves the card to Failed with "Cancelled by you". Retry continues the same session. `tequio cancel <id>` does the same from a terminal.

**Security.** The server listens only on 127.0.0.1 and refuses other `Host` names, which blocks DNS rebinding. Every request needs the token cookie. The cookie is `HttpOnly` and `SameSite=Strict`, set from the printed link, and the token lives in `.board/.server-token` (mode 0600) so it survives restarts. Writes must be same-origin JSON with an `X-Tequio` header. A strict CSP allows only same-origin scripts. Agent output is untrusted: Markdown is sanitized with DOMPurify, remote images are dropped, and links open without a referrer. If sanitizing doesn't work in a browser, the board shows Markdown as plain text instead.

**Trying it for free:** `TEQUIO_FAKE_DELAY_MS=4000 npm run tequio -- serve --executor fake` runs every stage on the fake executor, slowed down so you can watch it work. `npm run dev:web` rebuilds the board on change; reload the page to see it.

## Commands

```text
tequio init [--vault <path>]       create .board/ with config.yaml; set the notes vault
tequio new "<title>" [--ready]     create a research card (edit its body afterwards)
tequio new "<title>" --type code --repo <path>   create a code card for an allowed repo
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
tequio cancel <id>                 stop an in-progress card, or one waiting for an answer → failed
tequio reset <id>                  archive runs/<id> and put the card back in ready
```

Run them with `npm run tequio -- <command>` or `npx tsx src/cli.ts <command>`. Use `--board <path>` (or `TEQUIO_BOARD`) to pick a board other than `./.board`. `run` and `dispatch` take `--executor fake` for a free dry run.

## How a run works

- **One session per stage.** Each stage gets the card body, `PROGRESS.md`, the earlier stage outputs and any notes (verify findings, your feedback). It returns a structured answer (`src/stages/envelope.ts`). Tequio writes that answer to the stage file and appends its summary to `PROGRESS.md`. Every raw SDK message goes to `logs/<stage>.jsonl`.
- **Tools per stage** (`src/stages/definitions.ts`):
  - Research: web search, web fetch, read files
  - Plan: read files
  - Implement: Research's tools plus writes under `runs/<id>/work/`. For code cards: read, write and shell in the worktree, with no web.
  - Verify: read files. For code cards: also the shell, to run the tests.

  Each session gets exactly these tools in `dontAsk` mode, with path rules scoped to the run folder (or the worktree). A `PreToolUse` hook also denies any path outside it.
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

Tests use `FakeExecutor` and scripted SDK streams; they never call the API. `test/setup.ts` removes the key from the environment and replaces the SDK's `query()` with one that throws. Code-card tests use real git in temporary repos.

Two scripts spend real API credit and are only run by hand:
- `scripts/spike-sandbox.mts` checks that the sandbox holds under Tequio's options (about $0.05).
- `scripts/live-check-m4.sh` sets up a demo repo and board for the Milestone 4 live check. Setting it up is free; running the cards is not.

- Server tests drive the Hono app through `app.request()`, with no network.
- Web component tests (`web/test/`) run in jsdom.
- jsdom, not happy-dom: DOMPurify claims support under happy-dom but lets scripts through there.
