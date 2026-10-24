/**
 * `tequio compare`: run a research card's Research on Claude and on an
 * OpenCode model side by side, without moving the card, and write what each
 * produced plus a comparison (time, turns, tokens, cost, length, sources).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Board } from "./board.js";
import { effectiveBudget, readCard, stageConfigFor, updateCard, type Card } from "./card.js";
import type { Config } from "./config.js";
import type { Executor, StageRequest, StageResult } from "./executors/types.js";
import { JsonlLog } from "./log.js";
import { appendProgress } from "./progress.js";
import { STAGE_DEFINITIONS } from "./stages/definitions.js";
import { StageEnvelopeSchema, toJsonSchema } from "./stages/envelope.js";
import { systemPromptFor, userPromptFor } from "./stages/prompts.js";
import { TequioError, type ExecutorName } from "./types.js";

export interface CompareDeps {
  board: Board;
  config: Config;
  getExecutor: (name: ExecutorName) => Executor;
  now?: () => Date;
}

export const COMPARE_FILES = ["compare.md", "research.claude.md", "research.opencode.md"] as const;
const RUN_RE = /^\d{8}-\d{6}$/;

export function compareDir(board: Board, id: string): string {
  return join(board.runDir(id), "compare");
}

export interface ComparePlan {
  card: Card;
  dir: string;
  model: string;
  claudeModel: string;
  limits: { maxTurns: number; maxUsd: number };
}

/** Check a compare can run and pick its folder; throws with the reason when it can't. */
export function planCompare(deps: CompareDeps, id: string, opts: { model?: string } = {}): ComparePlan {
  const card = readCard(deps.board.findCardPath(id));
  const { fm } = card;
  if (fm.type !== "research") throw new TequioError(`Card ${fm.id} is a ${fm.type} card; compare runs Research of research cards only.`);
  const override = stageConfigFor(deps.config, fm, "research");
  const model = opts.model ?? (override.executor === "opencode" ? override.model : deps.config.opencode.models[0]);
  if (!model || !deps.config.opencode.models.includes(model)) {
    throw new TequioError(`${model ?? "No model"} is not on opencode.models in config.yaml (allowed: ${deps.config.opencode.models.join(", ") || "none"}).`);
  }
  const claudeModel = deps.config.stages.research.executor === "claude" ? deps.config.stages.research.model : "claude-sonnet-5-5";
  const budget = effectiveBudget(deps.config, fm);
  const maxUsd = Math.round((budget.max_usd - fm.cost_usd) * 1e6) / 1e6;
  if (maxUsd <= 0) throw new TequioError(`Card ${fm.id} has no budget left for Claude's half of the compare. Raise its budget first.`);
  const stamp = (deps.now ?? (() => new Date()))().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return { card, dir: join(compareDir(deps.board, fm.id), stamp), model, claudeModel, limits: { maxTurns: budget.max_turns, maxUsd } };
}

interface Side {
  label: "claude" | "opencode";
  model: string;
  result: StageResult;
  seconds: number;
  markdown: string | null;
}

const URL_RE = /https?:\/\/[^\s)<>\]"'`]+/g;
const urls = (md: string | null) => new Set((md ?? "").match(URL_RE)?.map((u) => u.replace(/[.,;:]+$/, "")) ?? []);
const words = (md: string | null) => (md ?? "").split(/\s+/).filter(Boolean).length;

function summarize(card: Card, sides: Side[]): string {
  const [a, b] = sides as [Side, Side];
  const row = (name: string, f: (s: Side) => string) => `| ${name} | ${f(a)} | ${f(b)} |`;
  const tokens = (s: Side) => (s.result.tokens ? `${s.result.tokens.input.toLocaleString("en-US")} in / ${s.result.tokens.output.toLocaleString("en-US")} out` : "not reported");
  const cost = (s: Side) =>
    s.label === "opencode" ? `$0.00 (free model${s.result.reportedCostUsd ? `; reported $${s.result.reportedCostUsd.toFixed(4)}` : ""})` : `$${s.result.costUsd.toFixed(4)}`;
  const onlyIn = (x: Side, y: Side) => [...urls(x.markdown)].filter((u) => !urls(y.markdown).has(u));
  const list = (items: string[]) => (items.length ? items.map((u) => `- ${u}`).join("\n") : "(none)");
  return [
    `# Compare · ${card.fm.id} ${card.fm.title}`,
    "Research of this card, run on both executors at the same time with the same prompt. The card itself did not move.",
    [
      "| | Claude | OpenCode |",
      "|---|---|---|",
      row("Model", (s) => `\`${s.model}\``),
      row("Outcome", (s) => s.result.outcome + (s.result.errors.length ? ` (${s.result.errors.join("; ").slice(0, 120)})` : "")),
      row("Time", (s) => `${s.seconds.toFixed(0)} s`),
      row("Turns", (s) => String(s.result.turns)),
      row("Tokens", tokens),
      row("Cost", cost),
      row("Words", (s) => String(words(s.markdown))),
      row("Sources cited", (s) => String(urls(s.markdown).size)),
    ].join("\n"),
    `## Sources only Claude cited\n\n${list(onlyIn(a, b))}`,
    `## Sources only OpenCode cited\n\n${list(onlyIn(b, a))}`,
    "Read `research.claude.md` and `research.opencode.md` for the outputs themselves.",
  ].join("\n\n") + "\n";
}

/** Run both halves (planned with planCompare) and write the results. Returns compare.md. */
export async function runCompare(deps: CompareDeps, plan: ComparePlan, opts: { signal?: AbortSignal } = {}): Promise<string> {
  const { card, dir } = plan;
  mkdirSync(join(dir, "logs"), { recursive: true });
  const marker = join(dir, "running");
  writeFileSync(marker, String(process.pid));
  const def = STAGE_DEFINITIONS.research;
  const signal = opts.signal ?? new AbortController().signal;
  const base = {
    cardId: card.fm.id,
    stage: "research" as const,
    attempt: 1,
    workDir: dir,
    writableDirs: [],
    capabilities: def.capabilities(card.fm.type),
    systemPrompt: systemPromptFor("research", card.fm.type),
    // No PROGRESS.md or earlier outputs: both start from the card alone.
    prompt: userPromptFor("research", { fm: card.fm, body: card.body, progress: "", priorOutputs: [], notes: [], attempt: 1 }),
    outputSchema: toJsonSchema(def.schema),
    limits: plan.limits,
    signal,
  };
  const run = async (label: Side["label"], executor: ExecutorName, model: string): Promise<Side> => {
    const log = new JsonlLog(join(dir, "logs", `${label}.jsonl`));
    const started = Date.now();
    const req: StageRequest = { ...base, model, onEvent: (event) => log.write({ msg: event }) };
    let result: StageResult;
    try {
      result = await deps.getExecutor(executor).runStage(req);
    } catch (err) {
      result = { outcome: "error", turns: 0, costUsd: 0, costReported: false, errors: [(err as Error).message] };
    }
    const parsed = StageEnvelopeSchema.safeParse(result.output);
    const markdown = result.outcome === "completed" && parsed.success ? parsed.data.output_markdown : null;
    if (result.outcome === "completed" && !parsed.success) result = { ...result, errors: ["The answer did not match the stage schema."] };
    writeFileSync(join(dir, `research.${label}.md`), markdown ?? `# No result\n\n${result.outcome}: ${result.errors.join("; ") || "no answer"}\n`);
    return { label, model, result, seconds: (Date.now() - started) / 1000, markdown };
  };
  try {
    const sides = await Promise.all([run("claude", "claude", plan.claudeModel), run("opencode", "opencode", plan.model)]);
    const summary = summarize(card, sides);
    writeFileSync(join(dir, "compare.md"), summary);
    const claude = sides[0];
    updateCard(card.path, (fm) => ({
      cost_usd: Math.round((fm.cost_usd + (claude.result.costReported ? claude.result.costUsd : 0)) * 1e6) / 1e6,
      turns: fm.turns + sides.reduce((n, s) => n + s.result.turns, 0),
    }));
    const runDir = deps.board.runDir(card.fm.id);
    if (existsSync(join(runDir, "PROGRESS.md"))) {
      appendProgress(runDir, {
        time: (deps.now ?? (() => new Date()))(),
        stage: "run",
        outcome: "compare",
        summary: `Compared Research on Claude (${plan.claudeModel}) and OpenCode (${plan.model}): see compare/${dir.split("/").pop()}/compare.md.`,
      });
    }
    return summary;
  } finally {
    rmSync(marker, { force: true });
  }
}

export interface CompareRunInfo {
  name: string;
  running: boolean;
  files: string[];
}

/** Earlier compares of a card, newest first. */
export function listCompares(board: Board, id: string): CompareRunInfo[] {
  const root = compareDir(board, id);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => RUN_RE.test(name) && statSync(join(root, name)).isDirectory())
    .sort()
    .reverse()
    .map((name) => ({
      name,
      running: existsSync(join(root, name, "running")),
      files: COMPARE_FILES.filter((f) => existsSync(join(root, name, f))),
    }));
}

/** One file of a compare run, or null if the name isn't one the board may read. */
export function readCompareFile(board: Board, id: string, run: string, file: string): string | null {
  if (!RUN_RE.test(run) || !(COMPARE_FILES as readonly string[]).includes(file)) return null;
  const path = join(compareDir(board, id), run, file);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}
