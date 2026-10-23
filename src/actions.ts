import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { Board } from "./board.js";
import { effectiveBudget, readCard, updateCard, type Card, type CardFrontmatter } from "./card.js";
import type { Config } from "./config.js";
import { acquireLock, lockHeld } from "./fsutil.js";
import { appendProgress, ensureProgress } from "./progress.js";
import { publishResearch } from "./publish.js";
import { cancelRequestPath, recoveryStep } from "./runner.js";
import { NOTE_HEADINGS, resumeMessages } from "./stages/prompts.js";
import { freshState, loadState, saveState, type RunState, type Step } from "./state.js";
import { TequioError } from "./types.js";

export interface ActionContext {
  board: Board;
  config: Config;
  now?: () => Date;
}

interface Loaded {
  path: string;
  card: Card;
  runDir: string;
  state: RunState;
  hadState: boolean;
}

/** Run an action on a card while holding its lock, so it can't race a run of the same card. */
function withCard<T>(ctx: ActionContext, id: string, fn: (c: Loaded) => T): T {
  const path = ctx.board.findCardPath(id);
  const first = readCard(path);
  const runDir = ctx.board.runDir(first.fm.id);
  mkdirSync(runDir, { recursive: true });
  const release = acquireLock(join(runDir, ".lock"), `Card ${first.fm.id}`);
  try {
    const card = readCard(path);
    ensureProgress(runDir, card.fm.id, card.fm.title);
    const existing = loadState(runDir);
    return fn({ path, card, runDir, state: existing ?? freshState(), hadState: !!existing });
  } finally {
    release();
  }
}

function describe(fm: CardFrontmatter): string {
  return fm.waiting_for ? `${fm.status} (waiting for ${fm.waiting_for.replace("_", " ")})` : fm.status;
}

function refuse(fm: CardFrontmatter, action: string): never {
  const hint = nextActionHint(fm);
  throw new TequioError(`Card ${fm.id} is ${describe(fm)}; there is nothing to ${action}.${hint ? ` Next: ${hint}` : ""}`);
}

/** Queue `step` and move the card back to In progress; a run or the dispatcher picks it up. */
function queue(ctx: ActionContext, c: Loaded, step: Step, outcome: string, summary: string): void {
  c.state.next = step;
  c.state.pending = null;
  saveState(c.runDir, c.state);
  updateCard(c.path, { status: "in_progress", waiting_for: null, question: null, error: null });
  appendProgress(c.runDir, { time: (ctx.now ?? (() => new Date()))(), stage: "run", outcome, summary });
}

const queuedMessage = (fm: CardFrontmatter, what: string) => `${what} Card ${fm.id} is queued.`;

export function approve(ctx: ActionContext, id: string): string {
  return withCard(ctx, id, (c) => {
    const { fm } = c.card;
    const now = (ctx.now ?? (() => new Date()))();
    if (fm.status === "waiting" && fm.waiting_for === "plan_approval") {
      c.state.implementAttempt += 1;
      queue(ctx, c, { stage: "implement", attempt: c.state.implementAttempt, notes: [] }, "plan approved", "Plan approved.");
      return queuedMessage(fm, "Plan approved.");
    }
    if (fm.status === "waiting" && fm.waiting_for === "verify") {
      c.state.pending = { kind: "review", attempt: c.state.implementAttempt };
      saveState(c.runDir, c.state);
      updateCard(c.path, { status: "review", waiting_for: null, question: null });
      appendProgress(c.runDir, { time: now, stage: "run", outcome: "review", summary: "Moved to Review as is, although Verify failed." });
      return `Card ${fm.id} moved to Review.`;
    }
    if (fm.status === "review") {
      const published = fm.type === "research"
        ? publishResearch({ vault: ctx.config.notes.vault, fm, runDir: c.runDir, date: now })
        : ({ skipped: `${fm.type} cards are not published` } as const);
      c.state.pending = null;
      saveState(c.runDir, c.state);
      updateCard(c.path, { status: "done", waiting_for: null, question: null });
      const short = "published" in published
        ? `Published ${published.published.length} notes to ${dirname(published.published[0]!).split(sep).slice(-2).join(sep)}.`
        : `Publish skipped: ${published.skipped}.`;
      const full = "published" in published ? `Published to ${published.published.join(" and ")}.` : short;
      appendProgress(c.runDir, { time: now, stage: "run", outcome: "done", summary: `Approved at Review. ${full}` });
      return `Card ${fm.id} is done. ${short}`;
    }
    return refuse(fm, "approve");
  });
}

export function revise(ctx: ActionContext, id: string, comment: string): string {
  return withCard(ctx, id, (c) => {
    const { fm } = c.card;
    const pending = c.state.pending;
    if (fm.status !== "waiting" || fm.waiting_for !== "plan_approval" || pending?.kind !== "plan_approval") refuse(fm, "revise");
    c.state.feedback.push({ kind: "revise", stage: "plan", text: comment, at: new Date().toISOString() });
    const step: Step = {
      stage: "plan",
      attempt: pending.attempt + 1,
      notes: [{ heading: NOTE_HEADINGS.planRevision, text: `The previous plan.md was reviewed. Requested changes:\n\n${comment}` }],
      ...(pending.sessionId ? { resume: { sessionId: pending.sessionId, message: resumeMessages.revise(comment) } } : {}),
    };
    queue(ctx, c, step, "plan revision", `Revision requested: ${comment}`);
    return queuedMessage(fm, "Revision requested.");
  });
}

export function answer(ctx: ActionContext, id: string, text: string): string {
  return withCard(ctx, id, (c) => {
    const { fm } = c.card;
    const pending = c.state.pending;
    if (fm.status !== "waiting" || fm.waiting_for !== "answer" || pending?.kind !== "answer") refuse(fm, "answer");
    c.state.feedback.push({ kind: "answer", stage: pending.stage, text, at: new Date().toISOString() });
    const step: Step = {
      stage: pending.stage,
      attempt: pending.attempt,
      notes: [{ heading: NOTE_HEADINGS.earlierAnswer, text: `Question: ${pending.question}\n\nAnswer: ${text}` }],
      ...(pending.sessionId
        ? { resume: { sessionId: pending.sessionId, message: resumeMessages.answer(pending.stage, pending.question, text) } }
        : {}),
    };
    queue(ctx, c, step, "answered", `Q: ${pending.question}\n\nA: ${text}`);
    return queuedMessage(fm, "Answer recorded.");
  });
}

export function sendBack(ctx: ActionContext, id: string, comment: string): string {
  return withCard(ctx, id, (c) => {
    const { fm } = c.card;
    const fromReview = fm.status === "review";
    if (!fromReview && !(fm.status === "waiting" && fm.waiting_for === "verify")) refuse(fm, "send back");
    // Cards that reached Review in Milestone 1 have no state; their result is attempt 1.
    if (!c.hadState) c.state.implementAttempt = 1;
    c.state.implementAttempt += 1;
    c.state.verifyRetries = 0;
    c.state.feedback.push({ kind: "send_back", stage: "implement", text: comment, at: new Date().toISOString() });
    const notes: Step["notes"] = [{ heading: NOTE_HEADINGS.reviewerFeedback, text: comment }];
    const verifyFile = join(c.runDir, "verify.md");
    if (existsSync(verifyFile)) {
      notes.push({ heading: NOTE_HEADINGS.verifyFindings, text: readFileSync(verifyFile, "utf8") });
    }
    queue(ctx, c, { stage: "implement", attempt: c.state.implementAttempt, notes }, "sent back", `Sent back to Implement: ${comment}`);
    return queuedMessage(fm, "Sent back to Implement.");
  });
}

export function retry(ctx: ActionContext, id: string): string {
  return withCard(ctx, id, (c) => {
    const { fm } = c.card;
    if (fm.status !== "failed") refuse(fm, "retry");
    const pending = c.state.pending;
    const step: Step = pending?.kind === "failed" ? pending.step : { stage: fm.stage ?? "research", attempt: 1, notes: [] };
    queue(ctx, c, step, "retry", `Retrying ${step.stage}.`);
    return queuedMessage(fm, `Retrying ${step.stage}.`);
  });
}

/**
 * If a card stopped at its budget and the budget now allows more, queue the
 * stopped step. Returns whether it did. Called by `tequio budget` and by the
 * dispatcher when it sees a card file change.
 */
export function resumeIfBudgetRaised(ctx: ActionContext, id: string): boolean {
  const path = ctx.board.findCardPath(id);
  const peek = readCard(path).fm;
  if (peek.status !== "waiting" || peek.waiting_for !== "budget") return false;
  return withCard(ctx, id, (c) => {
    const { fm } = c.card;
    const pending = c.state.pending;
    if (fm.status !== "waiting" || fm.waiting_for !== "budget" || pending?.kind !== "budget") return false;
    const now = effectiveBudget(ctx.config, fm);
    const raised = now.max_turns > pending.budgetAtStop.max_turns || now.max_usd > pending.budgetAtStop.max_usd;
    const room = now.max_turns > fm.turns && now.max_usd > fm.cost_usd;
    if (!raised || !room) return false;
    queue(ctx, c, pending.then, "budget raised", `Budget raised to ${now.max_turns} turns, $${now.max_usd}. Continuing ${pending.then.stage}.`);
    return true;
  });
}

export function setBudget(ctx: ActionContext, id: string, change: { turns?: number; usd?: number }): string {
  if (change.turns === undefined && change.usd === undefined) throw new TequioError("Give --turns and/or --usd.");
  if (change.turns !== undefined && !(Number.isInteger(change.turns) && change.turns > 0)) throw new TequioError("--turns must be a positive whole number.");
  if (change.usd !== undefined && !(change.usd > 0)) throw new TequioError("--usd must be a positive number.");
  const path = ctx.board.findCardPath(id);
  const { fm } = readCard(path);
  const budget = { ...effectiveBudget(ctx.config, fm), ...(change.turns ? { max_turns: change.turns } : {}), ...(change.usd ? { max_usd: change.usd } : {}) };
  updateCard(path, { budget });
  const resumed = resumeIfBudgetRaised(ctx, id);
  return `Card ${fm.id} budget: ${budget.max_turns} turns, $${budget.max_usd}.${resumed ? ` ${queuedMessage(fm, "Resuming the stopped stage.")}` : ""}`;
}

/**
 * Stop an In-progress card. A running stage is asked to stop through a
 * request file (works across processes); the runner then moves the card to
 * Failed, and Retry continues the stage. A queued card is moved directly.
 */
export function cancel(ctx: ActionContext, id: string): string {
  const path = ctx.board.findCardPath(id);
  const { fm } = readCard(path);
  if (fm.status !== "in_progress") refuse(fm, "cancel");
  const runDir = ctx.board.runDir(fm.id);
  if (lockHeld(join(runDir, ".lock"))) {
    writeFileSync(cancelRequestPath(runDir), new Date().toISOString());
    return `Cancelling card ${fm.id}; it moves to Failed when its stage stops (within a few seconds).`;
  }
  return withCard(ctx, id, (c) => {
    const step = c.state.next ?? recoveryStep(c.state, c.card.fm);
    c.state.next = null;
    c.state.current = null;
    c.state.pending = { kind: "failed", step };
    saveState(c.runDir, c.state);
    updateCard(c.path, { status: "failed", waiting_for: null, question: null, error: "Cancelled by you." });
    appendProgress(c.runDir, { time: (ctx.now ?? (() => new Date()))(), stage: "run", outcome: "cancelled", summary: "Cancelled by you before it ran. Retry continues it." });
    return `Card ${fm.id} cancelled.`;
  });
}

/** Drag between Backlog and Ready: the only moves the board allows by hand. */
export function move(ctx: ActionContext, id: string, to: "ready" | "backlog"): string {
  const path = ctx.board.findCardPath(id);
  const { fm } = readCard(path);
  const from = to === "ready" ? "backlog" : "ready";
  if (fm.status !== from) {
    throw new TequioError(`Card ${fm.id} is ${describe(fm)}; only ${from} cards move to ${to === "ready" ? "Ready" : "Backlog"}.`);
  }
  updateCard(path, { status: to });
  return `Card ${fm.id} is ${to === "ready" ? "ready" : "back in the backlog"}.`;
}

/** Override the plan gate for one card; null uses config gates.plan. Applies to the next time Plan finishes. */
export function setGatePlan(ctx: ActionContext, id: string, value: boolean | null): string {
  const path = ctx.board.findCardPath(id);
  const { fm } = updateCard(path, { gate_plan: value });
  const shown = value === null ? `default (${ctx.config.gates.plan ? "on" : "off"})` : value ? "on" : "off";
  return `Card ${fm.id} plan gate: ${shown}.`;
}

/** Archive the run folder and put the card back in Ready with its spend cleared. */
export function reset(ctx: ActionContext, id: string): { message: string; archived?: string } {
  const path = ctx.board.findCardPath(id);
  const { fm } = readCard(path);
  const runDir = ctx.board.runDir(fm.id);
  let archived: string | undefined;
  if (existsSync(runDir)) {
    const release = acquireLock(join(runDir, ".lock"), `Card ${fm.id}`);
    release();
    archived = `${runDir}.reset-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    renameSync(runDir, archived);
  }
  updateCard(path, { status: "ready", stage: null, question: null, waiting_for: null, error: null, cost_usd: 0, turns: 0 });
  const spend = `${fm.turns} ${fm.turns === 1 ? "turn" : "turns"}, $${fm.cost_usd.toFixed(2)}`;
  return { message: `Card ${fm.id} is ready again. Previous spend: ${spend}.`, archived };
}

/** The command a card is waiting for, for `show` and error messages. */
export function nextActionHint(fm: CardFrontmatter): string | null {
  const id = fm.id;
  switch (fm.status) {
    case "backlog":
      return `tequio ready ${id}`;
    case "ready":
    case "in_progress":
      return `tequio run ${id} (or a running tequio dispatch)`;
    case "review":
      return `tequio approve ${id}, or tequio send-back ${id} "<changes>"`;
    case "failed":
      return `tequio retry ${id}, or tequio reset ${id}`;
    case "waiting":
      switch (fm.waiting_for) {
        case "plan_approval":
          return `tequio approve ${id}, or tequio revise ${id} "<changes>"`;
        case "answer":
          return `tequio answer ${id} "<your answer>"`;
        case "budget":
          return `tequio budget ${id} --usd <amount> --turns <n> (or raise budget in the card)`;
        case "verify":
          return `tequio send-back ${id} "<guidance>", or tequio approve ${id} to accept it as is`;
        default:
          return `tequio reset ${id} (this card stopped before Milestone 2 and can't be resumed)`;
      }
    default:
      return null;
  }
}
