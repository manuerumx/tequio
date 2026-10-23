import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Board } from "./board.js";
import { effectiveBudget, readCard, stageConfigFor, updateCard, type Card, type CardFrontmatter } from "./card.js";
import type { Config } from "./config.js";
import type { Executor, StageResult } from "./executors/types.js";
import { acquireLock } from "./fsutil.js";
import { JsonlLog } from "./log.js";
import { appendProgress, ensureProgress, readProgress, type ProgressEntry } from "./progress.js";
import { STAGE_DEFINITIONS } from "./stages/definitions.js";
import { toJsonSchema, type StageEnvelope, type VerifyEnvelope } from "./stages/envelope.js";
import { NOTE_HEADINGS, resumeMessages, systemPromptFor, userPromptFor } from "./stages/prompts.js";
import { freshState, loadState, saveState, type RunState, type Step } from "./state.js";
import { TequioError, type ExecutorName, type Stage, type Status, type WaitingReason } from "./types.js";

export interface StageStart {
  phase: "start";
  stage: Stage;
  attempt: number;
  model: string;
  resumed: boolean;
}

export interface StageReport {
  phase: "end";
  stage: Stage;
  attempt: number;
  outcome: StageResult["outcome"] | "invalid_output" | "needs_input" | "verify_failed";
  turns: number;
  costUsd: number;
}

export interface RunnerDeps {
  board: Board;
  config: Config;
  getExecutor: (name: ExecutorName) => Executor;
  /** Called with every raw executor event, after it is logged. */
  onEvent?: (stage: Stage, event: unknown) => void;
  /** Called when a stage starts and ends, for progress lines. */
  onStage?: (info: StageStart | StageReport) => void;
  now?: () => Date;
  /** How often a running stage checks for a cancel request (default 1 s). */
  cancelPollMs?: number;
}

export interface RunSummary {
  cardId: string;
  status: Status;
  waitingFor: WaitingReason | null;
  stages: StageReport[];
  turns: number;
  costUsd: number;
  question: string | null;
  error: string | null;
}

const roundUsd = (n: number) => Math.round(n * 1e6) / 1e6;

/** A file asking the process running a card to cancel it (written by `tequio cancel` and the board). */
export function cancelRequestPath(runDir: string): string {
  return join(runDir, "cancel.request");
}

/** Abort reason for a cancel; any other reason (Ctrl-C, SIGTERM, dispatcher stop) pauses. */
export const CANCEL = "cancel";
const CANCEL_POLL_MS = 1000;

/** The step that continues a card whose run stopped without finishing a stage (crash, kill, power loss). */
export function recoveryStep(state: RunState, fm: CardFrontmatter): Step {
  const current = state.current;
  if (current?.sessionId) {
    return {
      stage: current.stage,
      attempt: current.attempt,
      resume: { sessionId: current.sessionId, message: resumeMessages.interrupted(current.stage) },
      notes: [{ heading: NOTE_HEADINGS.earlierStop, text: "An earlier session of this stage was interrupted before it finished." }],
    };
  }
  if (current) return { stage: current.stage, attempt: current.attempt, notes: [] };
  return { stage: fm.stage ?? "research", attempt: Math.max(1, state.implementAttempt), notes: [] };
}

/**
 * Advance a card until it stops: a gate, a question, a budget stop, Review,
 * failure, or an interruption. Starts Ready cards; continues In-progress cards
 * that have no live run (a queued action, or recovery after a crash).
 */
export async function runCard(deps: RunnerDeps, id: string, opts: { signal?: AbortSignal } = {}): Promise<RunSummary> {
  const { board, config } = deps;
  const now = deps.now ?? (() => new Date());
  const signal = opts.signal ?? new AbortController().signal;
  const cardPath = board.findCardPath(id);
  const initial = readCard(cardPath);
  const cardId = initial.fm.id;

  if (initial.fm.type !== "research") {
    throw new TequioError(`Card ${cardId} is a ${initial.fm.type} card; only research cards run before Milestone 4.`);
  }
  if (initial.fm.status !== "ready" && initial.fm.status !== "in_progress") {
    throw new TequioError(`Card ${cardId} is ${initial.fm.status}; only ready or in-progress cards can run.`);
  }

  const runDir = board.runDir(cardId);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  const release = acquireLock(join(runDir, ".lock"), `Card ${cardId}`);
  const reports: StageReport[] = [];
  let state: RunState = freshState();
  const save = () => saveState(runDir, state);
  const progress = (e: Omit<ProgressEntry, "time">) => appendProgress(runDir, { time: now(), ...e });

  const finish = (): RunSummary => {
    const { fm } = readCard(cardPath);
    return {
      cardId,
      status: fm.status,
      waitingFor: fm.waiting_for,
      stages: reports,
      turns: fm.turns,
      costUsd: fm.cost_usd,
      question: fm.question,
      error: fm.error,
    };
  };

  const wait = (reason: WaitingReason, question: string) =>
    updateCard(cardPath, { status: "waiting", waiting_for: reason, question });
  const fail = (error: string) => updateCard(cardPath, { status: "failed", waiting_for: null, error });

  const cancelFile = cancelRequestPath(runDir);
  const cancelled = (step: Step) => {
    rmSync(cancelFile, { force: true });
    state = { ...state, next: null, current: null, pending: { kind: "failed", step } };
    save();
    progress({ stage: step.stage, attempt: step.attempt, outcome: "cancelled", summary: "Cancelled by you. Retry continues this stage." });
    fail("Cancelled by you.");
  };

  async function runStep(step: Step): Promise<void> {
    const { stage, attempt } = step;
    const def = STAGE_DEFINITIONS[stage];
    if (existsSync(cancelFile)) return cancelled(step);
    let card: Card = readCard(cardPath);
    const budget = effectiveBudget(config, card.fm);
    const remaining = { turns: budget.max_turns - card.fm.turns, usd: roundUsd(budget.max_usd - card.fm.cost_usd) };
    const budgetLine = (c: Card) =>
      `${c.fm.turns}/${budget.max_turns} turns, $${c.fm.cost_usd.toFixed(2)}/$${budget.max_usd}`;

    if (remaining.turns <= 0 || remaining.usd <= 0) {
      const text = `Budget reached before ${stage}: ${budgetLine(card)}. Raise the card's budget to continue.`;
      state = { ...state, next: null, current: null, pending: { kind: "budget", budgetAtStop: budget, then: step } };
      save();
      progress({ stage, attempt, outcome: "budget stop", summary: text });
      wait("budget", text);
      return;
    }

    const stageConfig = stageConfigFor(config, card.fm, stage);
    const executor = deps.getExecutor(stageConfig.executor);
    const resume = step.resume && executor.supportsResume ? step.resume : undefined;
    state = { ...state, next: null, current: { stage, attempt, sessionId: resume?.sessionId } };
    save();
    card = updateCard(cardPath, { stage });

    const priorOutputs = def.inputs
      .map((s) => ({ stage: s, file: join(runDir, STAGE_DEFINITIONS[s].outputFile) }))
      .filter((p) => existsSync(p.file))
      .map((p) => ({ stage: p.stage, content: readFileSync(p.file, "utf8") }));
    const writableDirs = def.scratchDir ? [join(runDir, def.scratchDir)] : [];
    for (const dir of writableDirs) mkdirSync(dir, { recursive: true });

    const log = new JsonlLog(join(runDir, "logs", `${stage}.jsonl`));
    log.write({
      type: "tequio_attempt",
      stage,
      attempt,
      executor: executor.name,
      model: stageConfig.model,
      resume: resume ? { sessionId: resume.sessionId } : undefined,
      limits: { maxTurns: remaining.turns, maxUsd: remaining.usd },
    });
    deps.onStage?.({ phase: "start", stage, attempt, model: stageConfig.model, resumed: !!resume });

    // One controller per stage: a pause (the run's signal) or a cancel request aborts it.
    const stageController = new AbortController();
    const onPause = () => stageController.abort(signal.reason ?? "pause");
    if (signal.aborted) onPause();
    signal.addEventListener("abort", onPause, { once: true });
    const poll = setInterval(() => {
      if (existsSync(cancelFile)) stageController.abort(CANCEL);
    }, deps.cancelPollMs ?? CANCEL_POLL_MS);

    let result: StageResult;
    try {
      result = await executor.runStage({
        cardId,
        stage,
        attempt,
        workDir: runDir,
        writableDirs,
        capabilities: def.capabilities(card.fm.type),
        model: stageConfig.model,
        systemPrompt: systemPromptFor(stage),
        prompt: userPromptFor(stage, {
          fm: card.fm,
          body: card.body,
          progress: readProgress(runDir),
          priorOutputs,
          notes: step.notes,
          attempt,
        }),
        resume: resume && { ...resume, priorCostUsd: state.sessions[resume.sessionId]?.costUsd ?? 0 },
        outputSchema: toJsonSchema(def.schema),
        limits: { maxTurns: remaining.turns, maxUsd: remaining.usd },
        signal: stageController.signal,
        onEvent: (event) => {
          log.write({ attempt, msg: event });
          deps.onEvent?.(stage, event);
        },
        onSession: (sessionId) => {
          if (state.current) state = { ...state, current: { ...state.current, sessionId } };
          save();
        },
      });
    } catch (err) {
      result = { outcome: "error", turns: 0, costUsd: 0, costReported: false, errors: [(err as Error).message] };
    } finally {
      clearInterval(poll);
      signal.removeEventListener("abort", onPause);
    }

    log.write({
      type: "tequio_result",
      attempt,
      outcome: result.outcome,
      turns: result.turns,
      costUsd: result.costUsd,
      sessionId: result.sessionId,
      errors: result.errors,
    });
    card = updateCard(cardPath, (fm) => ({
      turns: fm.turns + result.turns,
      cost_usd: roundUsd(fm.cost_usd + (result.costReported ? result.costUsd : 0)),
    }));
    const sessionId = result.sessionId ?? state.current?.sessionId;
    if (sessionId) {
      const prior = state.sessions[sessionId];
      state.sessions[sessionId] = {
        stage,
        costUsd: result.sessionCostUsd ?? (prior?.costUsd ?? 0) + result.costUsd,
        turns: (prior?.turns ?? 0) + result.turns,
      };
    }

    const report = (outcome: StageReport["outcome"]) => {
      const r: StageReport = { phase: "end", stage, attempt, outcome, turns: result.turns, costUsd: result.costUsd };
      reports.push(r);
      deps.onStage?.(r);
    };
    const stageProgress = (outcome: string, summary: string) =>
      progress({ stage, attempt, outcome, turns: result.turns, costUsd: result.costUsd, summary });
    // The same stage, continuing `sessionId` when the executor can, otherwise fresh.
    const continueStep = (message: string, extraNotes: Step["notes"] = []): Step => ({
      stage,
      attempt,
      notes: [...step.notes, ...extraNotes],
      ...(sessionId && executor.supportsResume ? { resume: { sessionId, message } } : {}),
    });

    if (result.outcome === "resume_failed") {
      stageProgress("resume failed", `Could not resume the earlier session (${result.errors.join("; ")}). Starting the stage fresh.`);
      state = { ...state, current: null, next: { stage, attempt, notes: step.notes } };
      save();
      report("resume_failed");
      return;
    }
    if (result.outcome === "cancelled" && stageController.signal.reason === CANCEL) {
      report("cancelled");
      return cancelled(continueStep(resumeMessages.interrupted(stage)));
    }
    if (result.outcome === "cancelled") {
      state = { ...state, current: null, next: continueStep(resumeMessages.interrupted(stage)) };
      save();
      stageProgress("paused", "Stopped by the person. The stage continues from here on the next run.");
      report("cancelled");
      return;
    }
    state = { ...state, current: null };

    if (result.outcome === "turns_exhausted" || result.outcome === "budget_exhausted") {
      if (result.partialText) writeFileSync(join(runDir, `${stage}.partial.md`), result.partialText);
      const text = `Budget reached during ${stage}: ${budgetLine(card)}. Raise the card's budget to continue.`;
      const note = { heading: NOTE_HEADINGS.earlierStop, text: `An earlier session of this stage stopped at its budget. Partial output may be in ${stage}.partial.md.` };
      state.pending = { kind: "budget", budgetAtStop: budget, then: continueStep(resumeMessages.budget(stage), [note]) };
      save();
      stageProgress("budget stop", `${text}${result.partialText ? ` Partial output saved to ${stage}.partial.md.` : ""}`);
      wait("budget", text);
      report(result.outcome);
      return;
    }

    const failWith = (text: string, outcome: StageReport["outcome"]) => {
      state.pending = { kind: "failed", step: { stage, attempt, notes: step.notes } };
      save();
      stageProgress("failed", text);
      fail(text);
      report(outcome);
    };
    if (result.outcome === "error") {
      failWith(`${stage} failed: ${result.errors.join("; ") || "unknown error"}`, "error");
      return;
    }
    const parsed = def.schema.safeParse(result.output);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ");
      failWith(`${stage} returned an answer that does not match the stage schema: ${issues}`, "invalid_output");
      return;
    }
    const envelope = parsed.data as StageEnvelope | VerifyEnvelope;

    if (envelope.status === "needs_input") {
      const question = envelope.question?.trim() || `The ${stage} stage needs input but did not say what.`;
      state.pending = { kind: "answer", stage, attempt, sessionId, question };
      save();
      stageProgress("needs input", `${envelope.summary}\n\nQuestion: ${question}`);
      wait("answer", question);
      report("needs_input");
      return;
    }

    const outPath = join(runDir, def.outputFile);
    const backup = join(runDir, def.outputFile.replace(/\.md$/, `.attempt-${attempt - 1}.md`));
    if (attempt > 1 && existsSync(outPath) && !existsSync(backup)) copyFileSync(outPath, backup);
    writeFileSync(outPath, envelope.output_markdown.endsWith("\n") ? envelope.output_markdown : `${envelope.output_markdown}\n`);

    const verdict = stage === "verify" ? (envelope as VerifyEnvelope).verdict : undefined;
    stageProgress(verdict === "fail" ? "verify failed" : "done", envelope.summary);
    report(verdict === "fail" ? "verify_failed" : "completed");

    if (stage === "research") {
      state.next = { stage: "plan", attempt: 1, notes: [] };
    } else if (stage === "plan") {
      if (card.fm.gate_plan ?? config.gates.plan) {
        state.pending = { kind: "plan_approval", stage: "plan", attempt, sessionId };
        save();
        progress({ stage: "run", outcome: "waiting", summary: "Plan ready for your approval (plan.md)." });
        wait("plan_approval", "Plan ready for your approval (plan.md).");
        return;
      }
      state.implementAttempt += 1;
      state.next = { stage: "implement", attempt: state.implementAttempt, notes: [] };
    } else if (stage === "implement") {
      state.next = { stage: "verify", attempt, notes: [] };
    } else if (verdict === "pass") {
      state.pending = { kind: "review", attempt };
      save();
      progress({ stage: "run", outcome: "review", summary: "All criteria passed. Ready for your review." });
      updateCard(cardPath, { status: "review", stage: "verify", waiting_for: null, question: null });
      return;
    } else if (state.verifyRetries < config.verify.max_retries) {
      state.verifyRetries += 1;
      state.implementAttempt += 1;
      state.next = {
        stage: "implement",
        attempt: state.implementAttempt,
        notes: [{ heading: NOTE_HEADINGS.verifyFindings, text: `The last result failed verification. Address every failed criterion below.\n\n${envelope.output_markdown}` }],
      };
    } else {
      const n = config.verify.max_retries;
      const text = `Verify still fails after ${n} ${n === 1 ? "retry" : "retries"}. See verify.md.`;
      state.pending = { kind: "verify", attempt };
      save();
      progress({ stage: "run", outcome: "waiting", summary: text });
      wait("verify", text);
      return;
    }
    save();
  }

  try {
    const card = readCard(cardPath); // re-read under the lock
    if (card.fm.status === "ready") {
      ensureProgress(runDir, cardId, card.fm.title);
      state = { ...freshState(), next: { stage: "research", attempt: 1, notes: [] } };
      save();
      updateCard(cardPath, { status: "in_progress", stage: null, question: null, waiting_for: null, error: null });
      progress({ stage: "run", outcome: "started", summary: "Card picked up from Ready." });
    } else if (card.fm.status === "in_progress") {
      ensureProgress(runDir, cardId, card.fm.title);
      state = loadState(runDir) ?? freshState();
      if (!state.next) {
        state.next = recoveryStep(state, card.fm);
        if ((state.next.stage === "implement" || state.next.stage === "verify") && state.implementAttempt === 0) {
          state.implementAttempt = state.next.attempt;
        }
        save();
        const how = state.next.resume ? "resuming its session" : "starting it fresh";
        progress({ stage: "run", outcome: "recovered", summary: `The last run stopped during ${state.next.stage}; ${how}.` });
      }
    } else {
      throw new TequioError(`Card ${cardId} is ${card.fm.status}; only ready or in-progress cards can run.`);
    }

    while (state.next && !signal.aborted) await runStep(state.next);
    return finish();
  } catch (err) {
    // Leave the card in a state a person can see, then surface the error.
    try {
      if (state.current) state.pending = { kind: "failed", step: { stage: state.current.stage, attempt: state.current.attempt, notes: [] } };
      save();
      fail(`Tequio error: ${(err as Error).message}`);
    } catch {
      // The card file itself may be the problem; nothing more to record.
    }
    throw err;
  } finally {
    // A cancel that arrives after the card already stopped (a gate, Review) has nothing left to cancel.
    rmSync(cancelFile, { force: true });
    release();
  }
}
