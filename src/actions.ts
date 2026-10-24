import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { Board } from "./board.js";
import { effectiveBudget, readCard, updateCard, type Card, type CardFrontmatter } from "./card.js";
import { DEFAULT_CONFIG, opencodeStageProblem, type Config } from "./config.js";
import { acquireLock, lockHeld } from "./fsutil.js";
import { appendProgress, ensureProgress } from "./progress.js";
import { boardBaseDir, findAllowedRepo, usesRepo } from "./code.js";
import { opencodeCapabilityProblem } from "./executors/opencode.js";
import { STAGE_DEFINITIONS } from "./stages/definitions.js";
import { branchExists, removeWorktree, renameBranch } from "./git.js";
import { publishResearch } from "./publish.js";
import { cancelRequestPath, recoveryStep } from "./runner.js";
import { NOTE_HEADINGS, resumeMessages } from "./stages/prompts.js";
import { freshState, leftForPerson, loadState, saveState, type RunState, type Step } from "./state.js";
import { TequioError, type Stage } from "./types.js";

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
      const left = leftForPerson(c.state);
      c.state.pending = { kind: "review", attempt: c.state.implementAttempt, ...(left.length ? { leftForPerson: left } : {}) };
      saveState(c.runDir, c.state);
      updateCard(c.path, { status: "review", waiting_for: null, question: null });
      appendProgress(c.runDir, { time: now, stage: "run", outcome: "review", summary: "Moved to Review as is, although Verify failed." });
      return `Card ${fm.id} moved to Review.`;
    }
    if (fm.status === "review" && c.state.code) {
      const ws = c.state.code;
      let kept = "";
      try {
        removeWorktree(ws.repo, ws.worktree);
      } catch (err) {
        kept = ` The worktree was kept at ${ws.worktree}: ${(err as Error).message}`;
      }
      c.state.pending = null;
      saveState(c.runDir, c.state);
      updateCard(c.path, { status: "done", waiting_for: null, question: null });
      const pr = c.state.pr;
      const where = pr
        ? `Branch ${ws.branch} is on ${pr.remote} with a draft pull request: ${pr.url}.`
        : `Branch ${ws.branch} is ready; Tequio pushes it only when you open a pull request. Merge it with \`git -C ${ws.repo} merge ${ws.branch}\`.`;
      appendProgress(c.runDir, { time: now, stage: "run", outcome: "done", summary: `Approved at Review. ${where}${kept}` });
      return `Card ${fm.id} is done. ${pr ? "Its pull request is a draft until you mark it ready." : `Branch ${ws.branch} is ready to merge.`}${kept ? " The worktree was kept." : ""}`;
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
    const message =
      pending.reason === "blocked"
        ? resumeMessages.blocked(pending.stage, pending.stopped ?? pending.question, text)
        : pending.reason === "branch"
          ? resumeMessages.branch(pending.stage, text)
          : resumeMessages.answer(pending.stage, pending.question, text);
    const step: Step = {
      stage: pending.stage,
      attempt: pending.attempt,
      notes: [{ heading: NOTE_HEADINGS.earlierAnswer, text: `${pending.reason === "question" ? "Question" : "Tequio stopped the stage"}: ${pending.question}\n\nAnswer: ${text}` }],
      ...(pending.sessionId ? { resume: { sessionId: pending.sessionId, message } } : {}),
    };
    queue(ctx, c, step, "answered", `Q: ${pending.question}\n\nA: ${text}`);
    return queuedMessage(fm, "Answer recorded.");
  });
}

/**
 * Let a stopped browser action go ahead once: the stage's session resumes and
 * its first outward action passes the stop rules; any further one stops again.
 * Shell actions (git push and the like) can never be allowed.
 */
export function allowOnce(ctx: ActionContext, id: string): string {
  return withCard(ctx, id, (c) => {
    const { fm } = c.card;
    const pending = c.state.pending;
    if (fm.status !== "waiting" || fm.waiting_for !== "answer" || pending?.kind !== "answer" || pending.reason !== "blocked") {
      refuse(fm, "allow");
    }
    if (!pending.allowable) {
      throw new TequioError(`Card ${fm.id} was stopped before a shell action, which Tequio never runs. Answer it or cancel it instead.`);
    }
    const stopped = pending.stopped ?? pending.question;
    c.state.feedback.push({ kind: "answer", stage: pending.stage, text: `Allowed once: ${stopped}`, at: new Date().toISOString() });
    const step: Step = {
      stage: pending.stage,
      attempt: pending.attempt,
      allowOnce: true,
      notes: [{ heading: NOTE_HEADINGS.earlierAnswer, text: `Tequio stopped the stage before: ${stopped}\n\nThe person allowed that action once. Do exactly that action, once.` }],
      ...(pending.sessionId ? { resume: { sessionId: pending.sessionId, message: resumeMessages.allowed(pending.stage, stopped) } } : {}),
    };
    queue(ctx, c, step, "allowed once", `You allowed once: ${stopped}`);
    return queuedMessage(fm, "Allowed once.");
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
    const waitingOnExecutor = fm.status === "waiting" && fm.waiting_for === "executor";
    if (fm.status !== "failed" && !waitingOnExecutor) refuse(fm, "retry");
    const pending = c.state.pending;
    const step: Step =
      pending?.kind === "failed" || pending?.kind === "executor" ? pending.step : { stage: fm.stage ?? "research", attempt: 1, notes: [] };
    queue(ctx, c, step, "retry", `Retrying ${step.stage}.`);
    return queuedMessage(fm, `Retrying ${step.stage}.`);
  });
}

/**
 * Run the stage an OpenCode failure stopped on Claude instead: the card's
 * stages override for it is set to Claude (the config's Claude model for
 * that stage, or the default one) and the stage starts fresh.
 */
export function useClaude(ctx: ActionContext, id: string): string {
  return withCard(ctx, id, (c) => {
    const { fm } = c.card;
    const pending = c.state.pending;
    if (fm.status !== "waiting" || fm.waiting_for !== "executor" || pending?.kind !== "executor") refuse(fm, "run on Claude");
    const stage = pending.step.stage;
    const configured = ctx.config.stages[stage];
    const model = configured.executor === "claude" ? configured.model : DEFAULT_CONFIG.stages[stage].model;
    updateCard(c.path, (current) => ({ stages: { ...(current.stages ?? {}), [stage]: { executor: "claude", model } } }));
    // A Claude session can't continue an OpenCode one: start the stage fresh.
    queue(ctx, c, { stage, attempt: pending.step.attempt, notes: pending.step.notes }, "run on claude", `Running ${stage} on Claude (${model}) instead of ${pending.model}.`);
    return queuedMessage(fm, `Running ${stage} on Claude.`);
  });
}

/** Choose the executor and model for one stage of a card: "claude" (config's model) or an allowed "opencode/<model>". */
export function setStageExecutor(ctx: ActionContext, id: string, stage: Stage, choice: string): string {
  const path = ctx.board.findCardPath(id);
  const { fm } = readCard(path);
  if (choice !== "claude" && !ctx.config.opencode.models.includes(choice)) {
    throw new TequioError(`${choice} is not on opencode.models in config.yaml.`);
  }
  const problem = opencodeStageProblem(ctx.config, stage, { executor: choice === "claude" ? "claude" : "opencode", model: choice });
  if (problem) throw new TequioError(problem);
  const capabilityProblem = choice === "claude" ? null : opencodeCapabilityProblem(stage, STAGE_DEFINITIONS[stage].capabilities(fm.type));
  if (capabilityProblem) throw new TequioError(`Card ${fm.id} is a ${fm.type} card: ${capabilityProblem}`);
  const stages = { ...(fm.stages ?? {}) };
  if (choice === "claude" && ctx.config.stages[stage].executor === "claude") delete stages[stage];
  else stages[stage] = choice === "claude" ? { executor: "claude", model: DEFAULT_CONFIG.stages[stage].model } : { executor: "opencode", model: choice };
  updateCard(path, { stages: Object.keys(stages).length ? stages : null });
  return `Card ${fm.id} ${stage}: ${choice === "claude" ? "Claude" : choice}.`;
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
 * A card waiting for an answer (a question, or a stopped outward action) can
 * be cancelled instead of answered; Retry then starts that stage over.
 */
export function cancel(ctx: ActionContext, id: string): string {
  const path = ctx.board.findCardPath(id);
  const { fm } = readCard(path);
  if (fm.status === "waiting" && fm.waiting_for === "answer") {
    return withCard(ctx, id, (c) => {
      const pending = c.state.pending;
      if (pending?.kind !== "answer") refuse(c.card.fm, "cancel");
      c.state.pending = { kind: "failed", step: { stage: pending.stage, attempt: pending.attempt, notes: [] } };
      saveState(c.runDir, c.state);
      updateCard(c.path, { status: "failed", waiting_for: null, question: null, error: "Cancelled by you." });
      appendProgress(c.runDir, { time: (ctx.now ?? (() => new Date()))(), stage: "run", outcome: "cancelled", summary: `Cancelled by you instead of answering. Retry starts ${pending.stage} over.` });
      return `Card ${fm.id} cancelled.`;
    });
  }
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

/** Check that `repo` may be used by a code card; throws with the allowed list otherwise. */
export function checkRepo(ctx: ActionContext, repo: string): void {
  if (findAllowedRepo(ctx.config, boardBaseDir(ctx.board), repo)) return;
  const allowed = ctx.config.repos.allow.map((r) => (typeof r === "string" ? r : r.path));
  throw new TequioError(
    `${repo} is not on repos.allow in config.yaml. ${allowed.length ? `Allowed: ${allowed.join(", ")}.` : "No repos are allowed yet; add one there first."}`,
  );
}

/** Set a code card's repo. Only before it starts: a running card has its worktree. */
export function setRepo(ctx: ActionContext, id: string, repo: string): string {
  const path = ctx.board.findCardPath(id);
  const { fm } = readCard(path);
  if (!usesRepo(fm.type)) throw new TequioError(`Card ${fm.id} is a ${fm.type} card; only code and mixed cards have a repo.`);
  if (fm.status !== "backlog" && fm.status !== "ready") {
    throw new TequioError(`Card ${fm.id} is ${describe(fm)}; its repo can only change in Backlog or Ready.`);
  }
  checkRepo(ctx, repo);
  updateCard(path, { repo });
  return `Card ${fm.id} repo: ${repo}.`;
}

/** Override the plan gate for one card; null uses config gates.plan. Applies to the next time Plan finishes. */
export function setGatePlan(ctx: ActionContext, id: string, value: boolean | null): string {
  const path = ctx.board.findCardPath(id);
  const { fm } = updateCard(path, { gate_plan: value });
  const shown = value === null ? `default (${ctx.config.gates.plan ? "on" : "off"})` : value ? "on" : "off";
  return `Card ${fm.id} plan gate: ${shown}.`;
}

/**
 * Archive the run folder and put the card back in Ready with its spend
 * cleared. A code card's worktree is removed and its branch renamed, so its
 * commits are kept and the next run can start a fresh branch.
 */
export function reset(ctx: ActionContext, id: string): { message: string; archived?: string; branch?: string } {
  const path = ctx.board.findCardPath(id);
  const { fm } = readCard(path);
  const runDir = ctx.board.runDir(fm.id);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let archived: string | undefined;
  let branch: string | undefined;
  if (existsSync(runDir)) {
    const release = acquireLock(join(runDir, ".lock"), `Card ${fm.id}`);
    try {
      const ws = loadState(runDir)?.code;
      if (ws) {
        if (existsSync(ws.worktree)) removeWorktree(ws.repo, ws.worktree, { force: true });
        if (branchExists(ws.repo, ws.branch)) {
          branch = `${ws.branch}-reset-${stamp}`;
          renameBranch(ws.repo, ws.branch, branch);
        }
      }
    } finally {
      release();
    }
    archived = `${runDir}.reset-${stamp}`;
    renameSync(runDir, archived);
  }
  updateCard(path, { status: "ready", stage: null, question: null, waiting_for: null, error: null, cost_usd: 0, turns: 0 });
  const spend = `${fm.turns} ${fm.turns === 1 ? "turn" : "turns"}, $${fm.cost_usd.toFixed(2)}`;
  const kept = branch ? ` Its branch was kept as ${branch}.` : "";
  return { message: `Card ${fm.id} is ready again. Previous spend: ${spend}.${kept}`, archived, branch };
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
        case "executor":
          return `tequio retry ${id}, or tequio use-claude ${id}`;
        default:
          return `tequio reset ${id} (this card stopped before Milestone 2 and can't be resumed)`;
      }
    default:
      return null;
  }
}
