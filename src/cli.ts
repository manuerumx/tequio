#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { answer, approve, nextActionHint, retry, revise, sendBack, setBudget } from "./actions.js";
import { loadApiKey } from "./auth.js";
import { Board } from "./board.js";
import { effectiveBudget, readCard, stageConfigFor, updateCard } from "./card.js";
import { setVaultInConfig, type Config } from "./config.js";
import { Dispatcher } from "./dispatcher.js";
import { ClaudeExecutor } from "./executors/claude.js";
import { FakeExecutor } from "./executors/fake.js";
import type { Executor } from "./executors/types.js";
import { acquireLock } from "./fsutil.js";
import { readProgress } from "./progress.js";
import { expandHome } from "./publish.js";
import { runCard, type RunnerDeps, type RunSummary } from "./runner.js";
import { CARD_TYPES, EXECUTOR_NAMES, STAGES, TequioError, type CardType, type ExecutorName } from "./types.js";

const USAGE = `Usage: tequio <command> [options]

Board
  init [--vault <path>]          Create the board folder and config.yaml; set the notes vault
  new <title>                    Create a card (status backlog; --ready to queue it)
  ready <id>                     Move a card to Ready
  show <id>                      Print a card's state, run files, progress and next step
  reset <id>                     Archive a card's run folder and put it back in Ready

Running
  run <id>                       Run a Ready card, or continue an In-progress one, until it stops
  dispatch                       Watch the board and run cards as they become runnable

Gates
  approve <id>                   Approve the plan, accept a failed Verify, or approve at Review (Done)
  revise <id> <changes>          Redo the plan with your changes
  answer <id> <text>             Answer the agent's question
  send-back <id> <changes>       Send a Review (or failed-Verify) card back to Implement
  budget <id> [--turns N] [--usd N]   Change a card's budget; resumes a budget stop
  retry <id>                     Rerun the stage a failed card stopped at

Options
  --board <path>                 Board folder (default: $TEQUIO_BOARD or ./.board)
  --type <type>                  new: research | code | browse | mixed (default research)
  --ready                        new: create the card in Ready
  --executor <name>              run, dispatch: use this executor for every stage (fake = free dry run)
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

function shorten(s: string, n = 90): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** One line per tool call, from Agent SDK assistant messages. Other events are only logged. */
function describeEvent(event: unknown): string | undefined {
  const e = event as { type?: string; parent_tool_use_id?: string | null; message?: { content?: unknown[] } };
  if (e?.type !== "assistant" || e.parent_tool_use_id || !Array.isArray(e.message?.content)) return undefined;
  const calls = e.message.content
    .filter((b): b is { type: "tool_use"; name: string; input: Record<string, unknown> } => (b as { type?: string }).type === "tool_use")
    .map((b) => {
      if (b.name === "StructuredOutput") return "returning answer";
      const arg = b.input.query ?? b.input.url ?? b.input.file_path ?? b.input.pattern ?? b.input.command ?? "";
      return `${b.name}${arg ? ` ${shorten(String(arg), 80)}` : ""}`;
    });
  return calls.length ? calls.map((c) => `      · ${c}`).join("\n") : undefined;
}

function makeExecutors(board: Board, forced?: ExecutorName): (name: ExecutorName) => Executor {
  const cache = new Map<ExecutorName, Executor>();
  return (requested) => {
    const name = forced ?? requested;
    let executor = cache.get(name);
    if (!executor) {
      if (name === "claude") executor = new ClaudeExecutor({ apiKey: loadApiKey(), agentConfigDir: board.agentConfigDir });
      else if (name === "fake") executor = new FakeExecutor();
      else throw new TequioError("The OpenCode executor arrives in Milestone 6.");
      cache.set(name, executor);
    }
    return executor;
  };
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

function runnerDeps(board: Board, config: Config, forced: ExecutorName | undefined, prefix = ""): RunnerDeps {
  return {
    board,
    config,
    getExecutor: makeExecutors(board, forced),
    onStage: (info) => {
      if (info.phase === "start") {
        const attempt = info.attempt > 1 ? ` (attempt ${info.attempt})` : "";
        out(`${prefix}  ▸ ${info.stage}${attempt}${info.resumed ? " · resuming session" : ""} · ${info.model}`);
      } else {
        out(`${prefix}    ${info.outcome} · ${turns(info.turns)} · $${info.costUsd.toFixed(2)}`);
      }
    },
    onEvent: (_stage, event) => {
      const line = describeEvent(event);
      if (line) out(prefix ? line.replace(/^/gm, prefix) : line);
    },
  };
}

function printSummary(board: Board, summary: RunSummary, prefix = ""): void {
  const status = summary.waitingFor ? `${summary.status} (${summary.waitingFor.replace("_", " ")})` : summary.status;
  out(`${prefix}Card ${summary.cardId}: ${status} · ${turns(summary.turns)} · $${summary.costUsd.toFixed(2)} (estimate)`);
  if (summary.question) out(`${prefix}Needs you: ${summary.question}`);
  if (summary.error) out(`${prefix}Error: ${summary.error}`);
  const { fm } = readCard(board.findCardPath(summary.cardId));
  if (summary.status === "in_progress") out(`${prefix}Paused. Continue with: tequio run ${summary.cardId}`);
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

async function cmdDispatch(board: Board, forced?: ExecutorName): Promise<number> {
  const config = board.loadConfig();
  checkKey(config, forced, board.cardFiles().map((c) => ({ stages: readCard(c.path).fm })));
  const stamp = () => new Date().toTimeString().slice(0, 8);
  const dispatcher = new Dispatcher(runnerDeps(board, config, forced, "  "), {
    onStart: (id, reason) => out(`[${stamp()}] ${reason === "ready" ? "Starting" : "Continuing"} card ${id}`),
    onFinish: (summary) => {
      printSummary(board, summary, `[${stamp()}] `);
    },
    onError: (id, err) => process.stderr.write(`[${stamp()}] ${id ? `card ${id}: ` : ""}${err.message}\n`),
  });
  out(`Dispatching ${board.root} (concurrency ${config.concurrency}). Ctrl-C to stop; running stages pause and resume next time.`);
  await dispatcher.start();

  await new Promise<void>((resolveStop) => {
    let interrupts = 0;
    const stop = () => {
      interrupts++;
      if (interrupts > 1) process.exit(130);
      out(`\n[${stamp()}] Stopping… (Ctrl-C again to quit immediately)`);
      void dispatcher.stop().then(resolveStop);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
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
  out(`  type:    ${fm.type}`);
  out(`  status:  ${fm.status}${fm.stage ? ` (stage ${fm.stage}${waiting})` : ""}`);
  out(`  spend:   ${fm.turns}/${budget.max_turns} turns, $${fm.cost_usd.toFixed(2)}/$${budget.max_usd}`);
  if (fm.question) out(`  needs you: ${fm.question}`);
  if (fm.error) out(`  error:   ${fm.error}`);
  const hint = nextActionHint(fm);
  if (hint) out(`  next:    ${hint}`);
  const runDir = board.runDir(fm.id);
  if (!existsSync(runDir)) return;
  const files = readdirSync(runDir).filter((f) => !f.startsWith(".") && f !== "logs" && f !== "state.json");
  const logs = existsSync(join(runDir, "logs")) ? readdirSync(join(runDir, "logs")) : [];
  out(`  run:     ${shown(runDir)}: ${files.join(", ")}`);
  if (logs.length) out(`  logs:    ${logs.join(", ")}`);
  const progress = readProgress(runDir).trimEnd().split("\n");
  out();
  out(progress.slice(-30).join("\n"));
}

function cmdReset(board: Board, id: string): void {
  const path = board.findCardPath(id);
  const { fm } = readCard(path);
  const runDir = board.runDir(fm.id);
  let archived: string | undefined;
  if (existsSync(runDir)) {
    const release = acquireLock(join(runDir, ".lock"), `Card ${fm.id}`);
    release();
    archived = `${runDir}.reset-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    renameSync(runDir, archived);
  }
  updateCard(path, { status: "ready", stage: null, question: null, waiting_for: null, error: null, cost_usd: 0, turns: 0 });
  out(`Card ${fm.id} is ready again. Previous spend: ${turns(fm.turns)}, $${fm.cost_usd.toFixed(2)}.`);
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
      ready: { type: "boolean" },
      executor: { type: "string" },
      vault: { type: "string" },
      turns: { type: "string" },
      usd: { type: "string" },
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
      const card = board.createCard(title, type, values.ready ? "ready" : "backlog");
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
    case "show":
      cmdShow(board, id());
      return 0;
    case "reset":
      cmdReset(board, id());
      return 0;
    case "approve":
      out(approve(ctx(), id()));
      return 0;
    case "revise":
      out(revise(ctx(), id(), text("changes")));
      return 0;
    case "answer":
      out(answer(ctx(), id(), text("answer")));
      return 0;
    case "send-back":
      out(sendBack(ctx(), id(), text("changes")));
      return 0;
    case "budget":
      out(setBudget(ctx(), id(), { turns: parseNumber(values.turns, "--turns"), usd: parseNumber(values.usd, "--usd") }));
      return 0;
    case "retry":
      out(retry(ctx(), id()));
      return 0;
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
