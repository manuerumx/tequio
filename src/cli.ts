#!/usr/bin/env node
import { existsSync, readdirSync, renameSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { loadApiKey } from "./auth.js";
import { Board } from "./board.js";
import { effectiveBudget, readCard, stageConfigFor, updateCard } from "./card.js";
import { ClaudeExecutor } from "./executors/claude.js";
import { FakeExecutor } from "./executors/fake.js";
import type { Executor } from "./executors/types.js";
import { acquireLock } from "./fsutil.js";
import { readProgress } from "./progress.js";
import { runCard, type RunnerDeps } from "./runner.js";
import { CARD_TYPES, EXECUTOR_NAMES, STAGES, TequioError, type CardType, type ExecutorName } from "./types.js";

const USAGE = `Usage: tequio <command> [options]

Commands:
  init                     Create the board folder and config.yaml
  new <title>              Create a card (status backlog; --ready to queue it)
  ready <id>               Move a card to Ready
  run <id>                 Run a Ready card through Research, Plan, Implement, Verify
  show <id>                Print a card's state, run files and progress
  reset <id>               Archive a card's run folder and put it back in Ready

Options:
  --board <path>           Board folder (default: $TEQUIO_BOARD or ./.board)
  --type <type>            new: research | code | browse | mixed (default research)
  --ready                  new: create the card in Ready
  --executor <name>        run: use this executor for every stage (fake = free dry run)
  -h, --help               Show this help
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

async function cmdRun(board: Board, id: string, forced?: ExecutorName): Promise<number> {
  const config = board.loadConfig();
  const card = readCard(board.findCardPath(id));
  const needsClaude = STAGES.some((s) => (forced ?? stageConfigFor(config, card.fm, s).executor) === "claude");
  if (needsClaude) loadApiKey(); // fail before the card changes if the key is missing

  const budget = effectiveBudget(config, card.fm);
  out(`Running ${card.fm.id} "${card.fm.title}" (budget ${budget.max_turns} turns, $${budget.max_usd})${forced ? ` with the ${forced} executor` : ""}`);

  const controller = new AbortController();
  let interrupts = 0;
  process.on("SIGINT", () => {
    interrupts++;
    if (interrupts > 1) process.exit(130);
    out("\nCancelling the current stage… (Ctrl-C again to quit immediately)");
    controller.abort();
  });

  const deps: RunnerDeps = {
    board,
    config,
    getExecutor: makeExecutors(board, forced),
    onStage: (info) => {
      if (info.phase === "start") {
        out(`  ▸ ${info.stage}${info.attempt > 1 ? ` (attempt ${info.attempt})` : ""} · ${info.model}`);
      } else {
        out(`    ${info.outcome} · ${turns(info.turns)} · $${info.costUsd.toFixed(2)}`);
      }
    },
    onEvent: (_stage, event) => {
      const line = describeEvent(event);
      if (line) out(line);
    },
  };

  const summary = await runCard(deps, id, { signal: controller.signal });
  out();
  out(`Card ${summary.cardId}: ${summary.status} · ${turns(summary.turns)} · $${summary.costUsd.toFixed(2)} (estimate)`);
  if (summary.question) out(`Needs you: ${summary.question}`);
  if (summary.error) out(`Error: ${summary.error}`);
  out(`Outputs: ${shown(board.runDir(summary.cardId))}`);
  return summary.status === "failed" ? 1 : 0;
}

function cmdShow(board: Board, id: string): void {
  const config = board.loadConfig();
  const path = board.findCardPath(id);
  const { fm } = readCard(path);
  const budget = effectiveBudget(config, fm);
  out(`${fm.id} ${fm.title}`);
  out(`  file:    ${shown(path)}`);
  out(`  type:    ${fm.type}`);
  out(`  status:  ${fm.status}${fm.stage ? ` (stage ${fm.stage})` : ""}`);
  out(`  spend:   ${fm.turns}/${budget.max_turns} turns, $${fm.cost_usd.toFixed(2)}/$${budget.max_usd}`);
  if (fm.question) out(`  needs you: ${fm.question}`);
  if (fm.error) out(`  error:   ${fm.error}`);
  const runDir = board.runDir(fm.id);
  if (!existsSync(runDir)) return;
  const files = readdirSync(runDir).filter((f) => !f.startsWith("."));
  const logs = existsSync(join(runDir, "logs")) ? readdirSync(join(runDir, "logs")) : [];
  out(`  run:     ${shown(runDir)}: ${files.filter((f) => f !== "logs").join(", ")}`);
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
  updateCard(path, { status: "ready", stage: null, question: null, error: null, cost_usd: 0, turns: 0 });
  out(`Card ${fm.id} is ready again. Previous spend: ${turns(fm.turns)}, $${fm.cost_usd.toFixed(2)}.`);
  if (archived) out(`Previous run archived to ${shown(archived)}`);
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
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    out(USAGE);
    return command || values.help ? 0 : 1;
  }
  const board = new Board(values.board ?? process.env.TEQUIO_BOARD ?? ".board");
  const arg = rest.join(" ").trim();
  const needArg = (what: string) => {
    if (!arg) throw new TequioError(`${command} needs ${what}. See tequio --help.`);
    return arg;
  };

  switch (command) {
    case "init": {
      const created = board.init();
      out(created.length ? created.map((p) => `created ${shown(p)}`).join("\n") : `Board already set up at ${board.root}`);
      return 0;
    }
    case "new": {
      const type = (values.type ?? "research") as CardType;
      if (!CARD_TYPES.includes(type)) throw new TequioError(`--type must be one of ${CARD_TYPES.join(", ")}`);
      const card = board.createCard(needArg("a title"), type, values.ready ? "ready" : "backlog");
      out(`Created ${card.id}: ${shown(card.path)}`);
      out("Write the goal and acceptance criteria in the body, then `tequio ready` it.");
      return 0;
    }
    case "ready": {
      const path = board.findCardPath(needArg("a card id"));
      const { fm } = readCard(path);
      if (fm.status !== "backlog") throw new TequioError(`Card ${fm.id} is ${fm.status}; only backlog cards move to Ready.`);
      updateCard(path, { status: "ready" });
      out(`Card ${fm.id} is ready.`);
      return 0;
    }
    case "run": {
      const forced = values.executor as ExecutorName | undefined;
      if (forced && !EXECUTOR_NAMES.includes(forced)) {
        throw new TequioError(`--executor must be one of ${EXECUTOR_NAMES.join(", ")}`);
      }
      return cmdRun(board, needArg("a card id"), forced);
    }
    case "show":
      cmdShow(board, needArg("a card id"));
      return 0;
    case "reset":
      cmdReset(board, needArg("a card id"));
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
