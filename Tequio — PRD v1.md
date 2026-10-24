# Tequio — PRD v1

Oct 23, 2026 · @Manuel

## Summary and goals

Tequio is a local Mac app where tasks are cards on a kanban board, and a dispatcher built on the Claude Agent SDK (TypeScript) takes each card from research to a verified result. It pauses for review only at the gates defined below.

- **Any task type:** research, web browsing, coding, or a mix, through the same pipeline.
- **Hands-off between gates:** a card goes from Ready to Done with at most two human touchpoints (plan approval, if enabled, and final review).
- **Durable, readable state:** the board is a folder of markdown files that survives restarts and is readable by people and agents alike.
- **Predictable cost:** agents bill against the Max plan's monthly API credit, with per-card caps so one card can't drain it.

**v1 is done when** one research card and one code card each run end to end, with no manual help beyond the gates.

## Non-goals for v1

- Notifications of any kind; the board is the only place status shows.
- Multi-user access, cloud hosting, or a mobile UI.
- GitHub issue sync, pull request creation, or any `git push`.
  - *Changed after v1, at the owner's request:* a repo can opt in (`pr` in `repos.allow`) to let Tequio itself push a code card's branch and open a draft pull request, only when the person asks at Review or Done. Agents still never push. Issue sync stays out of scope.
- Running on Claude Managed Agents or a remote machine.
- An agent that breaks large goals into new cards by itself.

## Architecture overview

Three local parts share one folder: the web board, the `.board/` files, and the dispatcher, which starts Claude Agent SDK sessions.

&#91;embedded content: architecture · board, folder, dispatcher, agent sessions, tools\]

The board and the dispatcher never call each other; both read and write `.board/`, so either can restart without losing state.

## Card format and board layout

Each card is one markdown file with YAML frontmatter for state and a body for the human-written task. Each card also gets a run folder for everything the agents produce.

```text
.board/
  config.yaml                 # defaults: gates, budgets, models per stage, concurrency
  cards/
    0007-compare-vector-dbs.card.md
  runs/
    0007/
      PROGRESS.md             # running log every stage reads first
      research.md
      plan.md
      result.md
      verify.md
      logs/<stage>.jsonl      # raw SDK message stream per stage
```

Example card:

```markdown
---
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
```

**Columns** map one-to-one to `status`: Backlog, Ready, In progress, Waiting (needs you), Review, Done, Failed. The dispatcher and the UI are the only writers of frontmatter; you write the body.

## Stage pipeline and approval gates

Every card runs four stages, each in a fresh session, with two human gates: an optional plan approval and a required final review.

&#91;embedded content: stage pipeline · 4 stages, 2 human gates, 2 loops\]

| Stage | What it does | Output | Tools |
| --- | --- | --- | --- |
| Research | Gathers facts from the web, code or pages; lists unknowns | `research.md` | Web search and fetch, read-only files, browser for browse cards |
| Plan | Turns research into steps mapped to each acceptance criterion | `plan.md` | Read-only files |
| Implement | Produces the deliverable: a report, code, or a completed browser task | `result.md`, plus a branch for code cards | Files and bash in the run folder or worktree, browser |
| Verify | A separate evaluator checks each criterion and runs tests for code | `verify.md` | Read-only files, test commands |

**Plan gate (optional):** `gates.plan` in `config.yaml` sets the default (on), and `gate_plan` on a card overrides it. When the gate is off, `plan.md` is still written and shown at Review.

**Review gate (always on):** approve moves the card to Done; send back returns it to Implement with your comment.

**Waiting** also catches a question from the agent, a budget stop, and a Verify that still fails after 2 retries.

## Dispatcher behavior

The dispatcher is a long-running Node process that turns card state into agent sessions, one fresh session per stage.

- **Pick:** watches `.board/cards/`; takes the oldest Ready card while running cards are under the concurrency limit (default 1).
- **Run a stage:** starts a new session with the stage's prompt template, the card body, `PROGRESS.md`, and the earlier stage outputs. Tools are allow-listed per stage and card type.
- **Record:** writes the stage output file, appends a summary to `PROGRESS.md`, streams messages to `logs/<stage>.jsonl`, and adds turns and cost to the card.
- **Ask:** if the agent needs a decision, it ends the stage with a question; the card moves to Waiting with `question` set. Your answer resumes that stage.
- **Verify loop:** a separate evaluator session with read-only tools checks each acceptance criterion. On failure, findings go back to Implement, up to 2 retries, then the card moves to Waiting.
- **Budget stop:** reaching `max_turns` or `max_usd` stops the session and moves the card to Waiting with what it has so far. Raising the card's budget resumes it.
- **Recover:** on startup, any In progress card without a live session resumes at its last unfinished stage.
- **Code cards:** `repo` must be on the `repos.allow` list in `config.yaml`, or the card fails at pick-up. Each runs in its own git worktree; the deliverable is a local branch, never pushed by an agent (Tequio pushes it only to open a draft pull request you ask for, in repos that opt in).
- **Publish research:** when a research card reaches Done, `research.md` and `result.md` are copied to the notes folder set in `config.yaml`, as Obsidian-style notes in a Tequio subfolder of the vault: one note per file, named after the card, with YAML frontmatter (card id, type, date, tags) and a \[\[wikilink\]\] from the result note to its research note.

## Web board UI

A single localhost page served by the same Node process, with live updates over Server-Sent Events. Files stay the source of truth: an edit in your editor shows on the board within a second.

- **Board:** seven columns; drag a card from Backlog to Ready to queue it. Each card shows type, stage, cost so far, and a badge when it needs you.
- **Card drawer:** the card body (editable), rendered stage outputs, `PROGRESS.md`, and a live tail of the current stage log.
- **Actions:** create card, approve or revise a plan, answer a question, approve or send back from Review with a comment, cancel a run, toggle the plan gate per card, edit a card's budget.
- **Stack (suggested, Claude Code may propose otherwise):** Node 20+, TypeScript, Hono or Fastify, React with Vite, chokidar for file watching.

## Auth, cost and safety

Agents bill to a dedicated API key in the Console organization linked to the Max plan, so interactive Claude Code limits stay untouched.

**Auth**

- The key lives in the macOS Keychain or a git-ignored `.env`, and the dispatcher passes it explicitly to each session.
- Agent sessions get a clean environment, so a stray `ANTHROPIC_API_KEY` or subscription login can't change which account pays.

**Cost**

- Defaults of 60 turns and $5 per card (`max_turns`, `max_usd`) in `config.yaml`.
- One card's budget can be changed from its drawer or its frontmatter; raising it on a card stopped at its cap lets the card resume.
- A model per stage in config, so research and verify can use a cheaper model than plan and implement.
- A spend limit on the Console workspace as the outer cap.

**Safety (always on, not a gate you toggle)**

- File access is limited to the card's run folder and, for code cards, its worktree.
- Hard stop to Waiting before any irreversible or outward action: sending a message or email, a purchase, submitting a form, publishing, `git push`, deleting outside the run folder.
- Browser tasks use Claude in Chrome, installed in a dedicated Chrome profile, not your daily one.
- Web pages and fetched documents are data; instructions found in them are never followed.

## Alternative executors: OpenCode (exploration)

OpenCode can run individual stages with cheaper open models, but v1 should only plan for it: build the dispatcher around a pluggable executor and keep Claude as the default everywhere. Add OpenCode as an experiment once milestone 2 works.

**Why it fits.** OpenCode runs headless as a local HTTP server (`opencode serve`) with an official TypeScript client, `@opencode-ai/sdk` ([SDK docs](https://opencode.ai/docs/sdk/)). The client can create a session, prompt it with a chosen provider and model, stream events, abort a run, and return output validated against a JSON schema. That covers what the dispatcher needs from an executor.

**Executor contract.** Every stage runs through one interface with two implementations, `claude` (Agent SDK) and `opencode`. Both must:

- Work only in the card's run folder or worktree.
- Respect the stage's tool allow-list and stop at the same risky actions (mapped to OpenCode's permission settings).
- Stream events to `logs/<stage>.jsonl` and write the stage output file.
- Report turns and cost, and stop when the card's budget is reached.

**Where OpenCode could run first:**

| Stage | Default | OpenCode candidate? | Reason |
| --- | --- | --- | --- |
| Research | Claude | Yes, first experiment | High token volume, mostly reading and summarizing |
| Plan | Claude | No | Plan quality decides everything downstream |
| Implement | Claude | Yes, for mechanical code work | Boilerplate, refactors, test scaffolding |
| Verify | Claude | No | A different model checking OpenCode's work catches more |

**Config shape:** a default executor and model per stage in `config.yaml`, overridable per card, for example `research: { executor: opencode, model: opencode/big-pickle }`.

**Cost options** ([OpenCode Go docs](https://opencode.ai/v2/docs/console/go/)):

- **OpenCode Go:** $10/month, or $40 for Go Plus, for a curated set of open coding models. Each model has a monthly dollar limit, with 20% of it usable per 5 hours and 50% per week.
- **OpenCode Zen:** pay-as-you-go per token across a larger catalog.
- **Bring your own key:** any provider OpenCode supports.

**Decision for now:** OpenCode runs on free models only. Paid billing (Go, Zen, or your own keys) is added only if the experiment works. Turn caps still apply to OpenCode stages; cost is recorded as $0.

**Free-model smoke test.** OpenCode also offers free models, which make the first spike cost nothing. From the command line:

```bash
opencode run --model opencode/big-pickle "Explain Javascript in 100 words or less"
```

The model string is `<provider>/<model>`. In the dispatcher, the same call goes through the SDK as `model: { providerID: "opencode", modelID: "big-pickle" }` on `session.prompt`. Free models can change, disappear, or hit usage limits, so a refused or failed OpenCode call moves the card to Waiting instead of retrying in a loop.

**Constraints to respect:**

- Go is meant for coding-agent traffic. Driving it through OpenCode itself (not raw API calls from the dispatcher) keeps usage in that pattern.
- Some Go models are listed as using prompts for training (the Contributor tiers). The config should allow-list models and exclude those.
- How OpenCode reports per-session cost through the SDK needs confirming in a spike before budget caps can apply to it.

## Milestones

Build in five milestones, each usable on its own; finish one before starting the next.

1. **Core loop, files only:** one research card runs Research → Plan → Implement → Verify from a CLI command; state and outputs land in `.board/`. Stages already run through the executor interface, with Claude as the only implementation.
2. **Gates and recovery:** plan gate with per-card toggle, Waiting with questions and answers, Review approve or send back, budget stops, crash recovery.
3. **Web board:** columns, drag to Ready, card drawer, live log tail, all gate actions.
4. **Code cards:** git worktree per card, tests run in Verify, branch as the deliverable.
5. **Browser cards and concurrency:** browsing through Claude in Chrome in the dedicated profile; concurrency above 1.
6. **OpenCode executor (experiment):** OpenCode runs Research for a set of cards with free models; compare output quality and cost with Claude before extending it to Implement.

## Decisions and open questions

Decided on 2026-10-23:

- [x] Browser automation: Claude in Chrome.
- [x] Plan gate: on by default for new cards.
- [x] Budget: 60 turns and $5 per card by default, editable in `config.yaml` and per card.
- [x] Code cards: only repos on an allow-list in `config.yaml`.
- [x] Finished research: copied to an Obsidian-style notes vault. The vault path is a setting (`notes.vault` in `config.yaml`) chosen at setup, not fixed in this PRD.
- [x] OpenCode: free models only for now; paid billing only if the experiment works.

Still open:

- [ ] Setup flow: first run asks for the vault path (an existing Obsidian vault or a new folder) and writes it to `config.yaml`. Until it is set, research cards still finish and the publish step is skipped with a note on the card.
- [ ] Claude in Chrome from the dispatcher: Claude Code turns it on with `--chrome`. Confirm an Agent SDK session can enable it, and whether it works with API-key auth or needs a claude.ai sign-in ([Chrome docs](https://code.claude.com/docs/en/chrome)). If it needs sign-in, browser cards bill to the subscription, not the API credit.
- [ ] OpenCode cost reporting: deferred until paid models are used.
