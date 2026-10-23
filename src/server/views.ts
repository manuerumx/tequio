import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { nextActionHint } from "../actions.js";
import type { Board } from "../board.js";
import { bodyHash, effectiveBudget, readCard, type Card } from "../card.js";
import type { Config } from "../config.js";
import { lockHeld } from "../fsutil.js";
import type { CardDetail, CardView, RunFile, Stage } from "../shared/api-types.js";
import { STAGE_DEFINITIONS } from "../stages/definitions.js";
import { loadState } from "../state.js";
import { STAGES } from "../types.js";

const OUTPUT_ORDER = STAGES.map((s) => STAGE_DEFINITIONS[s].outputFile);

/** Run files the board may read, by name. Anything else (state, locks, scratch work) is not served. */
export function runFileKind(name: string): RunFile["kind"] | null {
  if (name === "PROGRESS.md") return "progress";
  if (OUTPUT_ORDER.includes(name)) return "output";
  if (/^(research|plan|result|verify)\.attempt-\d+\.md$/.test(name)) return "attempt";
  if (/^(research|plan|implement|verify)\.partial\.md$/.test(name)) return "partial";
  return null;
}

export function cardView(board: Board, config: Config, card: Card): CardView {
  const { fm } = card;
  const budget = effectiveBudget(config, fm);
  return {
    id: fm.id,
    title: fm.title,
    type: fm.type,
    status: fm.status,
    stage: fm.stage,
    waitingFor: fm.waiting_for,
    question: fm.question,
    error: fm.error,
    costUsd: fm.cost_usd,
    turns: fm.turns,
    budget: { maxTurns: budget.max_turns, maxUsd: budget.max_usd },
    gatePlan: fm.gate_plan,
    gatePlanEffective: fm.gate_plan ?? config.gates.plan,
    running: lockHeld(join(board.runDir(fm.id), ".lock")),
    needsYou: fm.status === "waiting" || fm.status === "review",
    hint: nextActionHint(fm),
    updatedAt: statSync(card.path).mtime.toISOString(),
  };
}

export function listRunFiles(runDir: string): RunFile[] {
  if (!existsSync(runDir)) return [];
  const rank = (f: RunFile) =>
    f.kind === "output" ? OUTPUT_ORDER.indexOf(f.name) : f.kind === "progress" ? 10 : f.kind === "attempt" ? 20 : 30;
  return readdirSync(runDir)
    .map((name) => ({ name, kind: runFileKind(name) }))
    .filter((f): f is { name: string; kind: RunFile["kind"] } => f.kind !== null)
    .map((f) => {
      const st = statSync(join(runDir, f.name));
      return { ...f, size: st.size, updatedAt: st.mtime.toISOString() };
    })
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function cardDetail(board: Board, config: Config, card: Card): CardDetail {
  const runDir = board.runDir(card.fm.id);
  const logsDir = join(runDir, "logs");
  const logs = existsSync(logsDir)
    ? STAGES.filter((s) => existsSync(join(logsDir, `${s}.jsonl`)))
    : [];
  const state = existsSync(runDir) ? loadState(runDir) : null;
  return {
    ...cardView(board, config, card),
    body: card.body,
    bodyHash: bodyHash(card.body),
    path: card.path,
    files: listRunFiles(runDir),
    logs: logs as Stage[],
    attempts: {
      implement: state?.implementAttempt ?? 0,
      verifyRetries: state?.verifyRetries ?? 0,
      maxVerifyRetries: config.verify.max_retries,
    },
  };
}

export function readCardSafe(path: string): Card | null {
  try {
    return readCard(path);
  } catch {
    return null;
  }
}
