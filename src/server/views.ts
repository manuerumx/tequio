import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { nextActionHint } from "../actions.js";
import { browserHolder, nextStageNeedsBrowser } from "../browser.js";
import type { Board } from "../board.js";
import { bodyHash, effectiveBudget, readCard, stageConfigFor, type Card } from "../card.js";
import type { Config } from "../config.js";
import { lockHeld } from "../fsutil.js";
import type { CardDetail, CardView, RunFile, Stage } from "../shared/api-types.js";
import { taskWritten } from "../shared/templates.js";
import { STAGE_DEFINITIONS } from "../stages/definitions.js";
import { leftForPerson, loadState } from "../state.js";
import { prAvailability } from "../pr.js";
import { draftsSummary } from "../drafts.js";
import { STAGES } from "../types.js";

const OUTPUT_ORDER = STAGES.map((s) => STAGE_DEFINITIONS[s].outputFile);

/** Run files the board may read, by name. Anything else (state, locks, scratch work) is not served. */
export function runFileKind(name: string): RunFile["kind"] | null {
  if (name === "PROGRESS.md") return "progress";
  if (name === "branch.md") return "branch";
  if (OUTPUT_ORDER.includes(name)) return "output";
  if (/^(research|plan|result|verify)\.attempt-\d+\.md$/.test(name)) return "attempt";
  if (/^(research|plan|implement|verify)\.partial\.md$/.test(name)) return "partial";
  return null;
}

/** "claude" or the "opencode/<model>" that runs a card's stage. */
function executorOf(config: Config, card: Card, stage: "research" | "implement"): string {
  const s = stageConfigFor(config, card.fm, stage);
  return s.executor === "opencode" ? s.model : s.executor;
}

/** The run state, or null when there is none or it can't be read (the board still shows the card). */
function stateOf(runDir: string) {
  try {
    return existsSync(runDir) ? loadState(runDir) : null;
  } catch {
    return null;
  }
}

export function cardView(board: Board, config: Config, card: Card, state = stateOf(board.runDir(card.fm.id))): CardView {
  const { fm } = card;
  const budget = effectiveBudget(config, fm);
  const running = lockHeld(join(board.runDir(fm.id), ".lock"));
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
    running,
    needsYou: fm.status === "waiting" || fm.status === "review",
    taskWritten: taskWritten(card.body),
    hint: nextActionHint(fm),
    repo: fm.repo,
    branch: state?.code?.branch ?? null,
    answerKind: fm.waiting_for === "answer" && state?.pending?.kind === "answer" ? state.pending.reason : null,
    leftForYou: leftForPerson(state),
    pr: state?.pr ? { url: state.pr.url } : null,
    canOpenPr: prAvailability({ board, config }, card, state).ok,
    ...draftsView(board, config, card, state),
    canAllowOnce: fm.waiting_for === "answer" && state?.pending?.kind === "answer" && state.pending.reason === "blocked" && !!state.pending.allowable,
    researchExecutor: executorOf(config, card, "research"),
    implementExecutor: executorOf(config, card, "implement"),
    waitingForBrowser: (fm.status === "ready" || (fm.status === "in_progress" && !running)) && nextStageNeedsBrowser(board, fm) ? browserHolder(board) : null,
    updatedAt: statSync(card.path).mtime.toISOString(),
  };
}

function draftsView(board: Board, config: Config, card: Card, state: ReturnType<typeof stateOf>): Pick<CardView, "drafts" | "canAddDrafts"> {
  const summary = draftsSummary({ board, config }, card, state);
  return { drafts: summary && { pending: summary.pending, invalid: summary.invalid, added: summary.added }, canAddDrafts: summary?.canAdd ?? false };
}

export function listRunFiles(runDir: string): RunFile[] {
  if (!existsSync(runDir)) return [];
  const rank = (f: RunFile) =>
    f.kind === "output" ? OUTPUT_ORDER.indexOf(f.name) : f.kind === "branch" ? 5 : f.kind === "progress" ? 10 : f.kind === "attempt" ? 20 : 30;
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
  const state = stateOf(runDir);
  const ws = state?.code;
  return {
    ...cardView(board, config, card, state),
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
    code: ws ? { repo: ws.repo, branch: ws.branch, base: ws.base, worktree: ws.worktree, worktreeExists: existsSync(ws.worktree) } : null,
  };
}

export function readCardSafe(path: string): Card | null {
  try {
    return readCard(path);
  } catch {
    return null;
  }
}
