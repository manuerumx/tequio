# Tequio

A local kanban board whose cards are worked on by Claude Agent SDK sessions. See `Tequio — PRD v1.md` for the full spec.

**Status: all six PRD milestones are done**, each one live-checked against the real API:

1. Core loop, files only
2. Gates and recovery
3. Web board
4. Code cards
5. Browser cards and concurrency
6. OpenCode executor (experiment)

All four card types run Research → Plan → Implement → Verify, driven from a local web board, the CLI, or a headless dispatcher:

- research: a report, published to an Obsidian vault
- code: a local branch, or a draft pull request you open at Review
- browse: a task done in Tequio's own Chrome profile
- mixed: code plus the browser

Cards pause at the plan gate, for agent questions, at budget stops, after a failing Verify, and at Review. Several run at once, and they survive restarts and crashes. All state lives in `.board/`.

Since Milestone 6:

- **OpenCode:** Research, and Implement of research and code cards, can run on free OpenCode models. `tequio compare` puts their Research next to Claude's.
- **Left for you:** criteria that only you can meet, like "the branch is pushed", go to Review as a "Left for you" list instead of failing Verify.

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
      pr: true                              # optional: allow draft pull requests (see below)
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
- **Pull requests (opt-in).** In a repo whose entry has `pr`, you can push the card's branch and open a draft pull request.
  - **How:** at Review, "Approve and open draft PR…" also approves the card. On a Done card, use "Open draft PR…". From the CLI, run `tequio pr <id>`; it asks first, and `--yes` skips the question.
  - **Preview first:** you see the remote, branch, base, title and body before anything is sent.
  - **Who runs it:** Tequio, outside the sandbox, with your own git and `gh` login. Agents never get `gh`, your token or GitHub, and `gh` and `git push` stay on their stop list.
  - **Settings:** `pr: true` pushes to `origin` and targets the repo's default branch. `pr: { remote: upstream, base: develop }` changes either.
  - **Push:** only the card's branch, without `--force`, with your hooks on. A different branch of the same name on the remote stops it.
  - **If `gh` fails after the push:** the card stays at Review, and trying again skips the push.
  - **PR body:** the card's Goal and Acceptance criteria, `result.md` and `verify.md` (with @mentions broken so nobody is pinged), and a line saying Tequio opened it. It is saved as `pr.md`, and the PR link goes to `PROGRESS.md` and the board.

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

## Browser cards

Browse and mixed cards use a browser: [Playwright MCP](https://github.com/microsoft/playwright-mcp) (`@playwright/mcp`, pinned) drives your installed Chrome. The PRD planned Claude in Chrome, but that needs a claude.ai sign-in and is turned off for API-key sessions. Playwright bills to the Tequio key like every other stage.

```yaml
browser:
  headless: false     # a visible window you can watch and step into; true hides it
  channel: chrome     # or msedge
```

- **Tequio's own profile.** The browser uses `.board/browser-profile`, never your daily one. Run `tequio browser` to open it and sign in to the sites your cards need. Cards wait while it's open. If a stage hits a sign-in page or a CAPTCHA, the agent stops and asks you to sign in there.
- **Tools.** Each browser stage gets an exact list of tools:
  - Research and Implement can navigate, read, click and type.
  - Verify can navigate, read and click, but not type.
  - No stage can run JavaScript in the page, upload or drop files, or change the browser itself.
  - Pages must be `http(s)`.
  - Screenshots go to `runs/<id>/browser/`, and `result.md` shows them inline.
- **Stages by card type:**
  - **Browse:** Research uses the web and the browser, Plan reads, Implement does the task in the browser (notes in `work/`), and Verify checks it read-only.
  - **Mixed:** a code card (repo, worktree, sandboxed shell) that can also use the browser, for example to check a dev server it started on `localhost`.
- **Outward actions stop for your OK.** A hook checks each browser action against the element the agent names, and stops before:
  - clicks that look like submit, send, post, buy, pay, book, sign up, delete, confirm…
  - Enter in a field that isn't a search box
  - accepting a page dialog

  The card goes to Waiting with "Tequio stopped the agent", and you choose one of three:
  - **Allow once:** the same session resumes and may do that one action; any further one stops again.
  - **Answer:** to continue without it.
  - **Cancel** the card.

  Each stage, and each resume after a stop, opens a fresh browser window on the profile: sign-ins carry over, open pages and half-filled forms don't, so the agent reopens the page before the allowed action.

  This is a best-effort check on the agent's own description of the element, so it can be fooled. Unlike the shell, the browser has no sandbox. The real limits are the profile, which only reaches sites you signed in to there, and Review.

## OpenCode (experiment)

A card's stages can run on a **free** [OpenCode](https://opencode.ai) model instead of Claude, chosen per card. OpenCode can't run any stage that uses the browser, and it writes or uses the shell only in Implement. So the stages it can run are:

- every stage of research cards
- Research, Plan and Implement of code cards; their Verify, which runs the tests in the shell, stays on Claude

Output quality depends on the model you pick; that's your call.

```yaml
opencode:
  models:                                # the only models Tequio will use
    - opencode/glm-5.3-flash-free        # no training on prompts
    - opencode/deepseek-v4.1-flash-free  # no training on prompts
    - opencode/big-pickle                # free period: prompts may be used to improve the model
    - opencode/mimo-v2.6-flash-free      # same
```

Pick it per card under Settings → "Research runs on" / "Implement runs on", or in the card:

```yaml
stages: { research: { executor: opencode, model: opencode/glm-5.3-flash-free }, implement: { executor: opencode, model: opencode/deepseek-v4.1-flash-free } }
```

- **Isolated.** Each OpenCode stage starts its own `opencode serve` from the pinned `opencode-ai` 1.19.4 in `node_modules`, never the `opencode` on your PATH.
  - It listens on 127.0.0.1 with a one-time password.
  - It gets a clean environment with no keys.
  - Its config, data and sessions live in `.board/opencode/`, and only the free `opencode` provider is enabled.
  - Your own OpenCode settings, keys and background service, a repo's `opencode.json`, and Claude Code's `CLAUDE.md` and skills are never loaded.
- **Permissions.** Everything is denied except reading the stage's folder, web search and fetch where the stage allows them, and OpenCode's `StructuredOutput` tool, which carries the stage's answer. The answer has the same shape as on Claude.
- **Implement on OpenCode** works inside the one folder it may write: a code card's worktree, or a research card's `work/`. Edits outside it are refused.
  - **Every shell command is checked first.** OpenCode asks before each one, and Tequio answers with the same stop list it uses for Claude: safe commands run, while outward ones (`git push`, network tools, publishing, deletes outside the worktree) are refused and stop the card at Waiting.
  - **But OpenCode's shell isn't in the OS sandbox,** so there's no network block, and the stop list doesn't stop reading files outside the worktree. Its environment still has no keys.
  - Tequio still commits a code card's work, restores the worktree after Verify, and stops whatever the stage's shell left running.
- **Free models only.** A model must be on the list and still free when the stage starts. Free models come and go. Cost is recorded as $0, and turns count against the card's budget.
- **When it fails** (a model is gone, rate-limited, or gives no usable answer), the card waits with the error. **Retry** runs it again on OpenCode, and **Run on Claude** switches that stage of the card to Claude and starts it fresh. There's no automatic retry loop.
- **If a model runs out of steps** without answering, Tequio asks it once more for the answer before giving up.

**Compare:** `tequio compare <id> [--model opencode/…]`, or the Compare tab of a research card, runs that card's Research on Claude and on the OpenCode model at the same time, from the same prompt, without moving the card.

It writes `runs/<id>/compare/<time>/` with both outputs and `compare.md`. That file covers outcome, time, turns, tokens, cost, length, and sources cited, including which sources only one side found. Claude's half is real spend, usually a few cents, and counts toward the card's budget.

## Cards that create cards

A research card can plan work for the board, such as a triage of a repo's open issues that turns each issue into a card. Its agents can't see the board or write to it, so Tequio tells them the card format and adds the cards for you:

- **The format.** Every stage of a research card gets a "Creating Tequio cards" section in its prompt. It covers the file name (`NNNN-title.card.md`), the board's next free id, the frontmatter, the card types, the repos on `repos.allow`, and the OpenCode models a card's Research and Implement may use (`stages:`). The section applies only when the card asks for cards.
- **Drafts.** Implement writes each card to `work/cards/` in the card's run folder. Verify gets Tequio's own check of every draft, so "add the cards to the backlog" passes when the drafts are valid. Valid means a known card type, a repo from `repos.allow` for code and mixed cards, and executors from `opencode.models` only where OpenCode can run that stage.
- **Adding them.** At Review or Done, "Add N draft cards to Backlog…" in the drawer, or `tequio add-drafts <id>`, shows what will be added and asks first (`--yes` skips the question). The cards land in Backlog with Tequio's fields reset: no stage, no spend. Their executors, budget and plan gate are kept. Invalid drafts are listed with the reason and left out. Fix one in `work/cards/` and add it later.
- **Ids.** If any draft id is taken by then, every draft gets the next free ids in order, and 4-digit references between them ("Depends on 0029") are updated. Issue numbers like `#1234` are left alone.
- **Records.** The drafts stay in `work/cards/` as part of the run's record. `state.json` remembers which were added, so none is added twice. Adding drafts doesn't approve the card.

## Running cards side by side

`concurrency` in config.yaml (or Settings on the board) sets how many cards run at once. A change applies to the next card the dispatcher starts, with no restart. Rules for sharing:

- **One browser at a time.** Only one card holds the browser (`.board/browser.lock`) at a time, because a Chrome profile can't be open twice. A card whose next stage needs the browser shows "Waiting for the browser" and doesn't take a slot until it gets it.
- **Same repo is fine.** Code cards in the same repo each have their own worktree, so they can run together.
- **Readable output.** `tequio dispatch` and `tequio serve` start each output line with its card id.
- **Leftover processes.** When a stage ends, including on pause or cancel, Tequio stops every process its session started, such as a dev server the agent left running in the background. The sandbox keeps the agent from stopping them itself, and Claude Code would otherwise wait for them. Tequio finds them three ways:
  - **The process tree** under the stage's Claude Code process.
  - **An environment marker** (`TEQUIO_STAGE_RUN`, plus Claude Code's own `CLAUDE_PID` and session id). This finds double-forked servers like `(npm start &)`, which leave the tree.
  - **Where they run.** It also stops processes launchd adopted during the stage that run in the card's folder. macOS hides the environment of its own binaries, such as `/usr/bin/python3`.

## The board

`tequio serve` runs the board and the dispatcher in one process on `http://127.0.0.1:4310` (`--port` to change). Open the link it prints; it contains a token that signs your browser in.

- **Seven columns,** one per status. Drag a card between Backlog and Ready; nothing else can be dragged. Done and Failed start folded to a narrow strip with their count; click one to unfold it, and the board remembers.
- **Tiles** show the card's type, stage, spend against its budget, a dot while it runs, and a badge when it needs you. Code cards also show their repo and branch. A Backlog or Ready card whose body is still empty or only the template says "Task not written yet".
- **What needs you.** The tab title counts the cards that need you, and the "N need you" button in the top bar opens them one after another, Waiting first, then Review. On load the board scrolls to the first of them, so a phone opens on that column.
- **The drawer** (click a card) has an action panel for the card's state. At a gate it shows what you're deciding on, `plan.md`, `verify.md` or `result.md`, above the buttons:
  - approve or revise a plan
  - answer a question
  - raise a budget
  - approve at Review or send back
  - cancel a run
  - retry or reset a failed card
  - move a card to Ready, asking first if its task isn't written

  Its tabs show the editable body, the rendered stage outputs (with `branch.md` and earlier attempts), PROGRESS.md, and a live tail of each stage's log. Settings hold the plan-gate toggle and the budget, plus a code card's repo while it's still in Backlog or Ready.
- **Settings** (top bar, or `#/settings`) edit the board's config.yaml: gates and budget, the stages' executors and models, repos (with setup, test and pull requests), OpenCode models, the browser, and the notes vault.
  - **Saving:** each section saves on its own and changes only its own values. Tequio edits the file's text in place, so your comments and their alignment stay, and checks the whole file the way the CLI does before writing. An invalid value is refused, and the file stays as it was.
  - **Conflicts:** if config.yaml changed since you opened Settings, the save is refused, so a hand edit is never lost.
  - **Second click:** adding a repo, turning on pull requests, adding an OpenCode model, or turning the plan gate off asks once more.
  - **When changes apply:** at once. The dispatcher reads config.yaml before it picks work, so the next stage started uses the new settings, while running stages keep theirs. Hand edits apply the same way.
  - **A broken hand edit:** the board shows a banner with the error, and the board and dispatcher keep the last good settings until it's fixed.
- **Live updates** come over Server-Sent Events, so an edit to a card in your editor shows within a second. A 5-second rescan covers file events the OS drops.
- **Cancel** stops the running stage and moves the card to Failed with "Cancelled by you". Retry continues the same session. `tequio cancel <id>` does the same from a terminal.

**Security.** The server listens only on 127.0.0.1 and refuses other `Host` names, which blocks DNS rebinding. Every request needs the token cookie. The cookie is `HttpOnly` and `SameSite=Strict`, set from the printed link, and the token lives in `.board/.server-token` (mode 0600) so it survives restarts. Writes must be same-origin JSON with an `X-Tequio` header. A strict CSP allows only same-origin scripts. Agent output is untrusted: Markdown is sanitized with DOMPurify, remote images are dropped, and links open without a referrer. If sanitizing doesn't work in a browser, the board shows Markdown as plain text instead.

**Trying it for free:** `TEQUIO_FAKE_DELAY_MS=4000 npm run tequio -- serve --executor fake` runs every stage on the fake executor, slowed down so you can watch it work. `npm run dev:web` rebuilds the board on change; reload the page to see it.

## Commands

```text
tequio init [--vault <path>]       create .board/ with config.yaml; set the notes vault
tequio new "<title>" [--ready]     create a research card (edit its body afterwards)
tequio new "<title>" --type code --repo <path>   create a code card for an allowed repo
tequio new "<title>" --type browse                a browser task
tequio new "<title>" --type mixed --repo <path>   code plus the browser
tequio browser                     open Tequio's browser profile to sign in to sites
tequio ready <id>                  backlog → ready
tequio run <id>                    run a ready card, or continue an in-progress one, until it stops
tequio serve [--port N]            web board + dispatcher on 127.0.0.1 (default 4310)
tequio dispatch                    watch the board and run cards as they become runnable (no web board)
tequio show <id>                   state, spend, run files, recent progress, and the next command

tequio approve <id>                plan gate → implement · failed verify → review · review → done (+ publish)
tequio revise <id> "<changes>"     plan gate: redo the plan (same session) with your changes
tequio answer <id> "<text>"        answer the agent's question (resumes the same session)
tequio allow <id>                  let a stopped browser action go ahead once
tequio send-back <id> "<changes>"  review or failed verify → implement, with your comment
tequio budget <id> [--turns N] [--usd N]   change the budget; resumes a budget stop
tequio retry <id>                  failed → rerun the stage it stopped at (also: OpenCode couldn't finish → try again)
tequio use-claude <id>             OpenCode couldn't finish a stage → run it on Claude instead
tequio compare <id> [--model M]    Research of a research card on Claude and on OpenCode, side by side
tequio cancel <id>                 stop an in-progress card, or one waiting for an answer → failed
tequio add-drafts <id> [--yes]     review or done: add the card drafts a research card wrote to the Backlog
tequio reset <id>                  archive runs/<id> and put the card back in ready
```

Run them with `npm run tequio -- <command>` or `npx tsx src/cli.ts <command>`. Use `--board <path>` (or `TEQUIO_BOARD`) to pick a board other than `./.board`. `run` and `dispatch` take `--executor fake` for a free dry run.

## How a run works

- **One session per stage.** Each stage gets the card body, `PROGRESS.md`, the earlier stage outputs and any notes (verify findings, your feedback). It returns a structured answer (`src/stages/envelope.ts`). Tequio writes that answer to the stage file and appends its summary to `PROGRESS.md`. Every raw SDK message goes to `logs/<stage>.jsonl`.
- **Tools per stage** (`src/stages/definitions.ts`):
  - Research: web search, web fetch, read files; the browser for browse and mixed cards
  - Plan: read files
  - Implement: Research's tools plus writes under `runs/<id>/work/`. For code cards: read, write and shell in the worktree, with no web. For browse cards: the browser instead of web search and fetch; mixed cards get both the code tools and the browser.
  - Verify: read files. For code cards: also the shell, to run the tests. For browse and mixed cards: the browser, read-only.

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
  - **Left for you.** Some criteria can only be met by an action Tequio never takes, like "the branch is pushed" or "the summary is emailed".
    - Verify flags them with `needs_person` (`push`, `publish`, `send`, `purchase`, `submit` or `delete`) and says what you need to do.
    - If those are the only failures, and a code card's tests pass, the card goes straight to Review with no Implement retries.
    - Review and `tequio show` then list what is left for you.
    - Tequio accepts a flag only where the card type can't take that action. Browse cards accept none of these, because they can submit or send with Allow once. Mixed cards accept only `push` and `publish`.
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
- `scripts/spike-browser.mts` checks the browser setup against a local test page (about $0.10).
- `scripts/spike-opencode.mts` checks the OpenCode setup: isolation, password, permissions, structured answers, abort and resume. It's free: free models and synthetic prompts.
- `scripts/live-check-m4.sh`, `scripts/live-check-m5.sh`, `scripts/live-check-m6.sh` and `scripts/live-check-opencode-implement.sh` set up a demo repo, a local test site and a board for each milestone's live check. Setting them up is free; running the cards is not.

- Server tests drive the Hono app through `app.request()`, with no network.
- Web component tests (`web/test/`) run in jsdom.
- jsdom, not happy-dom: DOMPurify claims support under happy-dom but lets scripts through there.
