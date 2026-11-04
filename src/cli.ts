#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { allowOnce, answer, approve, cancel, checkRepo, nextActionHint, reset, retry, revise, sendBack, setBudget, useClaude } from "./actions.js";
import { loadApiKey } from "./auth.js";
import { Board } from "./board.js";
import { openBrowserProfile } from "./browser.js";
import { usesRepo } from "./code.js";
import { planCompare, runCompare } from "./compare.js";
import { effectiveBudget, readCard, stageConfigFor, updateCard } from "./card.js";
import { setVaultInConfig, type Config } from "./config.js";
import { Dispatcher, type DispatcherEvents } from "./dispatcher.js";
import { makeExecutors } from "./executors/index.js";
import { readProgress } from "./progress.js";
import { expandHome } from "./publish.js";
import { runCard, type RunnerDeps, type RunSummary } from "./runner.js";
import { leftForPerson, loadState } from "./state.js";
import { LiveConfig } from "./settings.js";
import { openPr, planPr, prAvailability } from "./pr.js";
import { addDrafts, draftsSummary, planDrafts } from "./drafts.js";
import { startServer } from "./server/serve.js";
import { describeEvent } from "./shared/describe.js";
import { CARD_TYPES, EXECUTOR_NAMES, STAGES, TequioError, type CardType, type ExecutorName } from "./types.js";

const USAGE = `Usage: tequio <command> [options]

Board
  init [--vault <path>]          Create the board folder and config.yaml; set the notes vault
  new <title>                    Create a card (status backlog; --ready to queue it; code and mixed cards need --repo)
  ready <id>                     Move a card to Ready
  show <id>                      Print a card's state, run files, progress and next step
  reset <id>                     Archive a card's run folder and put it back in Ready
  browser                        Open Tequio's browser profile in Chrome to sign in to sites browser cards use

Running
  run <id>                       Run a Ready card, or continue an In-progress one, until it stops
  serve [--port N]               Web board on 127.0.0.1 (default port 4310), with the dispatcher
  dispatch                       Watch the board and run cards as they become runnable (no web board)
  compare <id> [--model M]       Run a research card's Research on Claude and on OpenCode side by side

Gates
  approve <id>                   Approve the plan, accept a failed Verify, or approve at Review (Done)
  revise <id> <changes>          Redo the plan with your changes
  answer <id> <text>             Answer the agent's question (or continue without a stopped action)
  allow <id>                     Let a stopped browser action (submit, send, buy...) go ahead once
  send-back <id> <changes>       Send a Review (or failed-Verify) card back to Implement
  budget <id> [--turns N] [--usd N]   Change a card's budget; resumes a budget stop
  retry <id>                     Rerun the stage a failed card stopped at (or one OpenCode couldn't finish)
  use-claude <id>                Run the stage OpenCode couldn't finish on Claude instead
  cancel <id>                    Stop an in-progress card, or one waiting for an answer (it moves to Failed)
  pr <id> [--yes]                Push a code card's branch and open a draft pull request with gh (repos with pr in repos.allow)
  add-drafts <id> [--yes]        Add the card drafts a research card wrote (work/cards/) to the Backlog

Options
  --board <path>                 Board folder (default: $TEQUIO_BOARD or ./.board)
  --type <type>                  new: research | code | browse | mixed (default research); mixed = code + browser
  --repo <path>                  new: the repo a code or mixed card works in (must be on repos.allow)
  --ready                        new: create the card in Ready
  --executor <name>              run, dispatch, serve: use this executor for every stage (fake = free dry run)
  --yes                          pr, add-drafts: don't ask first
  -h, --help                     Show this help
`;

function out(line = ""): void {
  process.stdout.write(`${line}\n`);
}

/** A path relative to the cwd when it is inside it, otherwise absolute. */
function shown(p: string): string {
  const rel = relative(process.cwd(), p);
  return rel && !rel.startsWith("..") ? rel : p;
}

function turns(n: number): string {
  return `${n} ${n === 1 ? "turn" : "turns"}`;
}

/** One line per tool call; the agent's prose is only logged. */
function describeForCli(event: unknown): string | undefined {
  const lines = describeEvent(event).map((l) => `      · ${l.text}`);
  return lines.length ? lines.join("\n") : undefined;
}

function parseExecutor(value: string | undefined): ExecutorName | undefined {
  if (value && !EXECUTOR_NAMES.includes(value as ExecutorName)) {
    throw new TequioError(`--executor must be one of ${EXECUTOR_NAMES.join(", ")}`);
  }
  return value as ExecutorName | undefined;
}

/** Fail before anything changes if a stage will need the API key and it is missing. */
function checkKey(config: Config, forced: ExecutorName | undefined, cards: { stages: Parameters<typeof stageConfigFor>[1] }[]): void {
  const needsClaude = forced
    ? forced === "claude"
    : cards.length === 0 || cards.some((c) => STAGES.some((s) => stageConfigFor(config, c.stages, s).executor === "claude"));
  if (needsClaude) loadApiKey();
}

/** `perCard`: prefix every line with its card id, for the dispatcher, where cards run side by side. */
function runnerDeps(board: Board, config: Config, forced: ExecutorName | undefined, perCard = false, liveConfig?: () => Config): RunnerDeps {
  const tag = (cardId: string) => (perCard ? `  ${cardId} ` : "");
  return {
    board,
    config,
    getExecutor: makeExecutors(board, forced, liveConfig ?? config),
    onStage: (info) => {
      const prefix = tag(info.cardId);
      if (info.phase === "start") {
        const attempt = info.attempt > 1 ? ` (attempt ${info.attempt})` : "";
        out(`${prefix}  ▸ ${info.stage}${attempt}${info.resumed ? " · resuming session" : ""} · ${info.model}`);
      } else {
        out(`${prefix}    ${info.outcome} · ${turns(info.turns)} · $${info.costUsd.toFixed(2)}`);
      }
    },
    onEvent: (_stage, event, cardId) => {
      const prefix = tag(cardId);
      const line = describeForCli(event);
      if (line) out(prefix ? line.replace(/^/gm, prefix) : line);
    },
  };
}

/** Criteria Verify left for the person (a push, an email), for a card at Review or Waiting (verify). */
function printLeftForYou(runDir: string, prefix = ""): void {
  if (!existsSync(runDir)) return;
  const left = leftForPerson(loadState(runDir));
  if (!left.length) return;
  out(`${prefix}Left for you (Tequio never does these):`);
  for (const l of left) out(`${prefix}  - ${l.criterion}: ${l.todo}`);
}

function printSummary(board: Board, summary: RunSummary, prefix = ""): void {
  const status = summary.waitingFor ? `${summary.status} (${summary.waitingFor.replace("_", " ")})` : summary.status;
  out(`${prefix}Card ${summary.cardId}: ${status} · ${turns(summary.turns)} · $${summary.costUsd.toFixed(2)} (estimate)`);
  if (summary.question) out(`${prefix}Needs you: ${summary.question}`);
  if (summary.error) out(`${prefix}Error: ${summary.error}`);
  const { fm } = readCard(board.findCardPath(summary.cardId));
  printLeftForYou(board.runDir(summary.cardId), prefix);
  if (summary.waitingForBrowser) out(`${prefix}Waiting for the browser (${summary.waitingForBrowser} has it); it continues when the browser is free.`);
  else if (summary.status === "in_progress") out(`${prefix}Paused. Continue with: tequio run ${summary.cardId}`);
  else {
    const hint = nextActionHint(fm);
    if (hint) out(`${prefix}Next: ${hint}`);
  }
}

async function cmdRun(board: Board, id: string, forced?: ExecutorName): Promise<number> {
  const config = board.loadConfig();
  const card = readCard(board.findCardPath(id));
  checkKey(config, forced, [{ stages: card.fm }]);

  const budget = effectiveBudget(config, card.fm);
  const verb = card.fm.status === "in_progress" ? "Continuing" : "Running";
  out(`${verb} ${card.fm.id} "${card.fm.title}" (budget ${budget.max_turns} turns, $${budget.max_usd})${forced ? ` with the ${forced} executor` : ""}`);

  const controller = new AbortController();
  let interrupts = 0;
  process.on("SIGINT", () => {
    interrupts++;
    if (interrupts > 1) process.exit(130);
    out("\nPausing the current stage… (Ctrl-C again to quit immediately)");
    controller.abort();
  });

  const summary = await runCard(runnerDeps(board, config, forced), id, { signal: controller.signal });
  out();
  printSummary(board, summary);
  out(`Outputs: ${shown(board.runDir(summary.cardId))}`);
  return summary.status === "failed" ? 1 : 0;
}

const stamp = () => new Date().toTimeString().slice(0, 8);

/** Files in cards/ the board skips because of their name; the dispatcher reports cards that don't parse. */
function warnSkippedFiles(board: Board): void {
  for (const { name, reason } of board.skippedCardFiles()) process.stderr.write(`warning: ${shown(join(board.cardsDir, name))} isn't on the board. ${reason}\n`);
}

function dispatchEvents(board: Board): DispatcherEvents {
  return {
    onStart: (id, reason) => out(`[${stamp()}] ${reason === "ready" ? "Starting" : "Continuing"} card ${id}`),
    onFinish: (summary) => printSummary(board, summary, `[${stamp()}] `),
    onError: (id, err) => process.stderr.write(`[${stamp()}] ${id ? `card ${id}: ` : ""}${err.message}\n`),
  };
}

/** Wait for Ctrl-C or SIGTERM, then run `stop` (a second Ctrl-C quits at once). */
function untilStopped(stop: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolveStop) => {
    let interrupts = 0;
    const onSignal = () => {
      interrupts++;
      if (interrupts > 1) process.exit(130);
      out(`\n[${stamp()}] Stopping… (Ctrl-C again to quit immediately)`);
      void stop().then(resolveStop);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}

async function cmdDispatch(board: Board, forced?: ExecutorName): Promise<number> {
  const config = board.loadConfig();
  checkKey(config, forced, board.cardFiles().map((c) => ({ stages: readCard(c.path).fm })));
  const events = dispatchEvents(board);
  const live = new LiveConfig(board.configPath, config, (message) => events.onError?.(null, new Error(message)));
  const dispatcher = new Dispatcher(runnerDeps(board, config, forced, true, () => live.get()), events, { config: () => live.get() });
  out(`Dispatching ${board.root} (concurrency ${config.concurrency}). Ctrl-C to stop; running stages pause and resume next time.`);
  warnSkippedFiles(board);
  await dispatcher.start();
  await untilStopped(() => dispatcher.stop());
  return 0;
}

async function cmdServe(board: Board, port: number, forced?: ExecutorName): Promise<number> {
  const config = board.loadConfig();
  checkKey(config, forced, board.cardFiles().map((c) => ({ stages: readCard(c.path).fm })));
  const events = dispatchEvents(board);
  const live = new LiveConfig(board.configPath, config, (message) => events.onError?.(null, new Error(message)));
  const served = await startServer({ deps: runnerDeps(board, config, forced, true, () => live.get()), port, events, live });
  out(`Tequio board for ${board.root}${forced ? ` (${forced} executor)` : ""}`);
  out(`Open: ${served.url}`);
  out("The dispatcher runs here too. Ctrl-C to stop; running stages pause and resume next time.");
  warnSkippedFiles(board);
  await untilStopped(() => served.stop());
  return 0;
}

async function cmdCompare(board: Board, id: string, model: string | undefined): Promise<number> {
  const config = board.loadConfig();
  loadApiKey(); // Claude's half needs it
  const deps = { board, config, getExecutor: makeExecutors(board, undefined, config) };
  const plan = planCompare(deps, id, { model });
  out(`Comparing Research of ${plan.card.fm.id} "${plan.card.fm.title}": Claude (${plan.claudeModel}) and OpenCode (${plan.model}), side by side…`);
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const summary = await runCompare(deps, plan, { signal: controller.signal });
  out();
  out(summary.split("\n## ")[0]!.trim());
  out();
  out(`Outputs: ${shown(plan.dir)}`);
  return 0;
}

/** After an action that queues work, say how it continues from the CLI. */
function queuedHint(board: Board, id: string): void {
  const { fm } = readCard(board.findCardPath(id));
  if (fm.status === "in_progress") {
    out(`Continue it with \`tequio run ${fm.id}\`, or a running \`tequio serve\` / \`tequio dispatch\` picks it up.`);
  }
}

/** Show what a pull request would send, ask, then push and open it. */
async function cmdPr(board: Board, id: string, yes: boolean): Promise<number> {
  const ctx = { board, config: board.loadConfig() };
  const plan = planPr(ctx, id);
  const base = plan.base ?? "the default branch";
  out(`Card ${plan.cardId}: push ${plan.branch} (${plan.commits} ${plan.commits === 1 ? "commit" : "commits"}) to ${plan.remote} (${plan.remoteUrl})`);
  out(`and open a draft pull request on ${plan.github.owner}/${plan.github.name} into ${base}${plan.approves ? ", then approve the card (Done)" : ""}.`);
  out();
  out(`Title: ${plan.title}`);
  out();
  out(plan.body.trimEnd());
  out();
  if (!yes) {
    if (!process.stdin.isTTY) throw new TequioError("tequio pr asks before pushing; pass --yes to run it without a terminal.");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const reply = (await rl.question("Push and open the draft pull request? [y/N] ")).trim().toLowerCase();
    rl.close();
    if (reply !== "y" && reply !== "yes") {
      out("Nothing was pushed.");
      return 1;
    }
  }
  out(await openPr(ctx, id));
  return 0;
}

async function cmdAddDrafts(board: Board, id: string, yes: boolean): Promise<number> {
  const ctx = { board, config: board.loadConfig() };
  const plan = planDrafts(ctx, id);
  out(`Card ${plan.cardId}: add ${plan.add.length} card ${plan.add.length === 1 ? "draft" : "drafts"} to the Backlog${plan.renumbered ? " (renumbered: some ids were taken)" : ""}:`);
  for (const d of plan.add) {
    const executors = d.research === "claude" && d.implement === "claude" ? "" : `; Research ${d.research}, Implement ${d.implement}`;
    out(`  ${d.id}${d.from ? ` (was ${d.from})` : ""} ${d.title} [${d.type}${d.repo ? `, ${d.repo}` : ""}${executors}]`);
  }
  if (plan.invalid.length) {
    out();
    out("Left out:");
    for (const d of plan.invalid) out(`  ${d.file}: ${d.reason}`);
  }
  if (plan.added.length) out(`Added earlier: ${plan.added.map((a) => a.id).join(", ")}`);
  out();
  if (!yes) {
    if (!process.stdin.isTTY) throw new TequioError("tequio add-drafts asks first; pass --yes to run it without a terminal.");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const reply = (await rl.question("Add them to the Backlog? [y/N] ")).trim().toLowerCase();
    rl.close();
    if (reply !== "y" && reply !== "yes") {
      out("Nothing was added.");
      return 1;
    }
  }
  out(addDrafts(ctx, id));
  return 0;
}

function cmdShow(board: Board, id: string): void {
  const config = board.loadConfig();
  const path = board.findCardPath(id);
  const { fm } = readCard(path);
  const budget = effectiveBudget(config, fm);
  const waiting = fm.waiting_for ? `, waiting for ${fm.waiting_for.replace("_", " ")}` : "";
  out(`${fm.id} ${fm.title}`);
  out(`  file:    ${shown(path)}`);
  out(`  type:    ${fm.type}${fm.repo ? ` (repo ${fm.repo})` : ""}`);
  out(`  status:  ${fm.status}${fm.stage ? ` (stage ${fm.stage}${waiting})` : ""}`);
  out(`  spend:   ${fm.turns}/${budget.max_turns} turns, $${fm.cost_usd.toFixed(2)}/$${budget.max_usd}`);
  if (fm.question) out(`  needs you: ${fm.question}`);
  if (fm.error) out(`  error:   ${fm.error}`);
  const hint = nextActionHint(fm);
  if (hint) out(`  next:    ${hint}`);
  const runDir = board.runDir(fm.id);
  if (!existsSync(runDir)) return;
  printLeftForYou(runDir, "  ");
  const drafts = draftsSummary({ board, config }, readCard(path), loadState(runDir));
  if (drafts) {
    const parts = [
      ...(drafts.pending ? [`${drafts.pending} to add${drafts.canAdd ? ` (tequio add-drafts ${fm.id})` : " at Review"}`] : []),
      ...(drafts.invalid ? [`${drafts.invalid} invalid`] : []),
      ...(drafts.added.length ? [`added as ${drafts.added.join(", ")}`] : []),
    ];
    out(`  drafts:  ${parts.join("; ")}`);
  }
  const ws = loadState(runDir)?.code;
  if (ws) {
    out(`  branch:  ${ws.branch} (from ${ws.base.slice(0, 12)} in ${shown(ws.repo)})`);
    out(`  worktree: ${shown(ws.worktree)}${existsSync(ws.worktree) ? "" : " (removed)"}`);
    const state = loadState(runDir);
    if (state?.pr) out(`  pr:      ${state.pr.url} (draft when opened)`);
    else if (prAvailability({ board, config }, readCard(path), state).ok) out(`  pr:      none yet; tequio pr ${fm.id} pushes the branch and opens a draft`);
  }
  const files = readdirSync(runDir).filter((f) => !f.startsWith(".") && f !== "logs" && f !== "state.json");
  const logs = existsSync(join(runDir, "logs")) ? readdirSync(join(runDir, "logs")) : [];
  out(`  run:     ${shown(runDir)}: ${files.join(", ")}`);
  if (logs.length) out(`  logs:    ${logs.join(", ")}`);
  const progress = readProgress(runDir).trimEnd().split("\n");
  out();
  out(progress.slice(-30).join("\n"));
}

function cmdReset(board: Board, id: string): void {
  const { message, archived } = reset({ board, config: board.loadConfig() }, id);
  out(message);
  if (archived) out(`Previous run archived to ${shown(archived)}`);
}

async function cmdInit(board: Board, vaultFlag: string | undefined): Promise<void> {
  const hadConfig = existsSync(board.configPath);
  const created = board.init();
  out(created.length ? created.map((p) => `created ${shown(p)}`).join("\n") : `Board already set up at ${board.root}`);

  let vault = vaultFlag;
  if (vault === undefined && !hadConfig && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    vault = (await rl.question("Obsidian vault for finished research (an existing vault or a new folder; Enter to skip): ")).trim();
    rl.close();
  }
  if (!vault) {
    if (!hadConfig) out("No notes vault set; finished research cards won't be published. Set one later with `tequio init --vault <path>`.");
    return;
  }
  const absolute = resolve(expandHome(vault));
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    throw new TequioError(`${absolute} is not a folder. Create it (or pick an existing vault) and run \`tequio init --vault\` again.`);
  }
  writeFileSync(board.configPath, setVaultInConfig(readFileSync(board.configPath, "utf8"), absolute));
  board.loadConfig(); // validate what was written
  out(`Notes vault: ${absolute} (research is published to its Tequio/ folder)`);
}

function parseNumber(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TequioError(`${flag} must be a number.`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      board: { type: "string" },
      type: { type: "string" },
      repo: { type: "string" },
      model: { type: "string" },
      ready: { type: "boolean" },
      executor: { type: "string" },
      vault: { type: "string" },
      turns: { type: "string" },
      usd: { type: "string" },
      port: { type: "string" },
      yes: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    out(USAGE);
    return command || values.help ? 0 : 1;
  }
  const board = new Board(values.board ?? process.env.TEQUIO_BOARD ?? ".board");
  const id = () => {
    if (!rest[0]) throw new TequioError(`${command} needs a card id. See tequio --help.`);
    return rest[0];
  };
  const text = (what: string) => {
    const t = rest.slice(1).join(" ").trim();
    if (!t) throw new TequioError(`${command} needs ${what}: tequio ${command} <id> "<${what}>"`);
    return t;
  };
  const ctx = () => ({ board, config: board.loadConfig() });

  switch (command) {
    case "init":
      await cmdInit(board, values.vault);
      return 0;
    case "new": {
      const type = (values.type ?? "research") as CardType;
      if (!CARD_TYPES.includes(type)) throw new TequioError(`--type must be one of ${CARD_TYPES.join(", ")}`);
      const title = rest.join(" ").trim();
      if (!title) throw new TequioError("new needs a title. See tequio --help.");
      if (usesRepo(type)) {
        if (!values.repo) throw new TequioError(`A ${type} card needs --repo <path> (a repo listed under repos.allow).`);
        checkRepo(ctx(), values.repo);
      } else if (values.repo) {
        throw new TequioError("Only code and mixed cards have a repo; add --type code or --type mixed.");
      }
      const card = board.createCard(title, type, values.ready ? "ready" : "backlog", undefined, values.repo ?? null);
      out(`Created ${card.id}: ${shown(card.path)}`);
      out("Write the goal and acceptance criteria in the body, then `tequio ready` it.");
      return 0;
    }
    case "ready": {
      const path = board.findCardPath(id());
      const { fm } = readCard(path);
      if (fm.status !== "backlog") throw new TequioError(`Card ${fm.id} is ${fm.status}; only backlog cards move to Ready.`);
      updateCard(path, { status: "ready" });
      out(`Card ${fm.id} is ready.`);
      return 0;
    }
    case "run":
      return cmdRun(board, id(), parseExecutor(values.executor));
    case "dispatch":
      return cmdDispatch(board, parseExecutor(values.executor));
    case "serve": {
      const port = parseNumber(values.port, "--port") ?? 4310;
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TequioError("--port must be 0-65535.");
      return cmdServe(board, port, parseExecutor(values.executor));
    }
    case "show":
      cmdShow(board, id());
      return 0;
    case "reset":
      cmdReset(board, id());
      return 0;
    case "approve":
      out(approve(ctx(), id()));
      queuedHint(board, id());
      return 0;
    case "revise":
      out(revise(ctx(), id(), text("changes")));
      queuedHint(board, id());
      return 0;
    case "answer":
      out(answer(ctx(), id(), text("answer")));
      queuedHint(board, id());
      return 0;
    case "use-claude":
      out(useClaude(ctx(), id()));
      queuedHint(board, id());
      return 0;
    case "compare":
      return cmdCompare(board, id(), values.model);
    case "allow":
      out(allowOnce(ctx(), id()));
      queuedHint(board, id());
      return 0;
    case "browser":
      out(openBrowserProfile(board, board.loadConfig()));
      return 0;
    case "send-back":
      out(sendBack(ctx(), id(), text("changes")));
      queuedHint(board, id());
      return 0;
    case "budget":
      out(setBudget(ctx(), id(), { turns: parseNumber(values.turns, "--turns"), usd: parseNumber(values.usd, "--usd") }));
      queuedHint(board, id());
      return 0;
    case "retry":
      out(retry(ctx(), id()));
      queuedHint(board, id());
      return 0;
    case "cancel":
      out(cancel(ctx(), id()));
      return 0;
    case "pr":
      return cmdPr(board, id(), values.yes ?? false);
    case "add-drafts":
      return cmdAddDrafts(board, id(), values.yes ?? false);
    default:
      throw new TequioError(`Unknown command "${command}". See tequio --help.`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    if (err instanceof TequioError || (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      process.stderr.write(`tequio: ${(err as Error).message}\n`);
    } else {
      process.stderr.write(`tequio: unexpected error\n${(err as Error).stack ?? err}\n`);
    }
    process.exit(1);
  },
);
