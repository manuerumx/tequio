import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Board } from "./board.js";
import { effectiveBudget, readCard, stageConfigFor, updateCard, type Card, type CardFrontmatter } from "./card.js";
import { takeBrowser } from "./browser.js";
import { boardBaseDir, branchFor, findAllowedRepo, runSetup, sandboxPaths, usesRepo, type RepoEntry } from "./code.js";
import type { Config } from "./config.js";
import type { Executor, StageResult } from "./executors/types.js";
import { acquireLock } from "./fsutil.js";
import { branchSummary, commitAll, createWorktree, currentBranch, git, headSha, repoInfo, restoreTo, worktreeChanges } from "./git.js";
import { JsonlLog } from "./log.js";
import { appendProgress, ensureProgress, readProgress, type ProgressEntry } from "./progress.js";
import { STAGE_DEFINITIONS } from "./stages/definitions.js";
import { toJsonSchema, type StageEnvelope, type VerifyEnvelope } from "./stages/envelope.js";
import { NOTE_HEADINGS, resumeMessages, systemPromptFor, userPromptFor } from "./stages/prompts.js";
import { cardFormatSection, draftsCheckSection } from "./drafts.js";
import { judgeVerify, leftForPersonText } from "./stages/verify.js";
import { freshState, loadState, saveState, type CodeWorkspace, type RunState, type Step } from "./state.js";
import { TequioError, type ExecutorName, type Stage, type Status, type WaitingReason } from "./types.js";

export interface StageStart {
  phase: "start";
  cardId: string;
  stage: Stage;
  attempt: number;
  model: string;
  resumed: boolean;
}

export interface StageReport {
  phase: "end";
  cardId: string;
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
  onEvent?: (stage: Stage, event: unknown, cardId: string) => void;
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
  /** The card's next stage needs the browser and someone else has it; the card stays In progress and runs later. */
  waitingForBrowser: string | null;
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

  if (initial.fm.status !== "ready" && initial.fm.status !== "in_progress") {
    throw new TequioError(`Card ${cardId} is ${initial.fm.status}; only ready or in-progress cards can run.`);
  }

  const runDir = board.runDir(cardId);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  const release = acquireLock(join(runDir, ".lock"), `Card ${cardId}`);
  const reports: StageReport[] = [];
  let waitingForBrowser: string | null = null;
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
      waitingForBrowser,
    };
  };

  const wait = (reason: WaitingReason, question: string) =>
    updateCard(cardPath, { status: "waiting", waiting_for: reason, question });
  const fail = (error: string) => updateCard(cardPath, { status: "failed", waiting_for: null, error });

  const failStep = (step: Step, text: string, detail?: string) => {
    state = { ...state, next: null, current: null, pending: { kind: "failed", step } };
    save();
    progress({ stage: step.stage, attempt: step.attempt, outcome: "failed", summary: detail ? `${text}\n\n${detail}` : text });
    fail(text);
  };
  const waitForBranch = (step: Step, ws: CodeWorkspace, found: string | null, sessionId: string | undefined) => {
    const question = `The worktree left branch ${ws.branch} (it is on ${found ?? "a detached HEAD"}). Put it back with \`git -C ${ws.worktree} switch ${ws.branch}\`, then answer to continue.`;
    state = { ...state, next: null, current: null, pending: { kind: "answer", stage: step.stage, attempt: step.attempt, sessionId, question, reason: "branch" } };
    save();
    progress({ stage: step.stage, attempt: step.attempt, outcome: "waiting", summary: question });
    wait("answer", question);
  };

  /**
   * A code card's worktree, created on first use: the repo must be on
   * repos.allow, the setup command must have run, and the worktree must be on
   * the card's branch. Returns null after recording why the card stopped.
   */
  async function prepareCode(step: Step, fm: CardFrontmatter): Promise<{ ws: CodeWorkspace; entry: RepoEntry } | null> {
    if (!fm.repo) {
      failStep(step, "Code cards need a repo: set repo on the card to one listed under repos.allow in config.yaml.");
      return null;
    }
    const entry = findAllowedRepo(config, boardBaseDir(board), fm.repo);
    if (!entry) {
      failStep(step, `Repo ${fm.repo} is not on repos.allow in config.yaml, so this card can't use it.`);
      return null;
    }
    if (!state.code) {
      const info = repoInfo(entry.path);
      if ("problem" in info) {
        failStep(step, `Can't use repo ${fm.repo}: ${info.problem}.`);
        return null;
      }
      const worktree = board.worktreeDir(cardId);
      if (existsSync(worktree)) {
        failStep(step, `${worktree} already exists. Move it away, then retry.`);
        return null;
      }
      const branch = branchFor(fm);
      try {
        mkdirSync(board.worktreesDir, { recursive: true });
        createWorktree(info.root, worktree, branch, info.head);
      } catch (err) {
        failStep(step, `Couldn't create the worktree: ${(err as Error).message}`);
        return null;
      }
      state.code = { repo: info.root, gitCommonDir: info.commonDir, branch, base: info.head, worktree, setupDone: false, setupPaths: [] };
      save();
      progress({ stage: "run", outcome: "worktree", summary: `Created branch ${branch} from ${info.head.slice(0, 12)} in ${info.root}, checked out at ${worktree}.` });
    }
    const ws = state.code;
    if (!existsSync(ws.worktree)) {
      failStep(step, `The worktree ${ws.worktree} is missing. Reset the card to start over.`);
      return null;
    }
    if (!ws.setupDone) {
      if (entry.setup) {
        progress({ stage: "run", outcome: "setup", summary: `Running the repo's setup command: ${entry.setup}` });
        const setup = await runSetup({ command: entry.setup, cwd: ws.worktree, logPath: join(runDir, "logs", "setup.log"), signal });
        if (setup.aborted) return null; // paused; the step runs again, setup included, next time
        if (!setup.ok) {
          const how = setup.timedOut ? "timed out" : `exited with ${setup.exitCode ?? "a signal"}`;
          failStep(step, `Setup (${entry.setup}) ${how}. See logs/setup.log; Retry runs it again.`, setup.tail);
          return null;
        }
        const left = worktreeChanges(ws.worktree);
        ws.setupPaths = left.untracked;
        const notes = [
          ...(left.untracked.length ? [`It left files git doesn't ignore, which Tequio will not commit: ${left.untracked.join(", ")}.`] : []),
          ...(left.changed.length ? [`It changed tracked files, which will be committed with the change: ${left.changed.join(", ")}.`] : []),
        ];
        progress({ stage: "run", outcome: "setup", summary: `Setup finished.${notes.length ? ` ${notes.join(" ")}` : ""}` });
      }
      ws.setupDone = true;
      save();
    }
    const on = currentBranch(ws.worktree);
    if (on !== ws.branch) {
      waitForBranch(step, ws, on, step.resume?.sessionId);
      return null;
    }
    return { ws, entry };
  }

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

    const code = usesRepo(card.fm.type) ? await prepareCode(step, card.fm) : null;
    if (usesRepo(card.fm.type) && !code) return;
    if (existsSync(cancelFile)) return cancelled(step); // setup can take a while

    const capabilities = def.capabilities(card.fm.type);
    const needsBrowser = capabilities.includes("browser") || capabilities.includes("browser_read");
    let releaseBrowser = () => {};
    if (needsBrowser) {
      const taken = takeBrowser(board, cardId);
      if ("busy" in taken) {
        waitingForBrowser = taken.busy; // the step stays queued; the dispatcher retries when the browser is free
        return;
      }
      releaseBrowser = taken.release;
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
    const writableDirs = code
      ? capabilities.includes("write_files") ? [code.ws.worktree] : []
      : def.scratchDir ? [join(runDir, def.scratchDir)] : [];
    for (const dir of writableDirs) mkdirSync(dir, { recursive: true });
    // Verify must not change the branch: remember where it starts and put the worktree back afterwards.
    const verifyHead = code && stage === "verify" ? headSha(code.ws.worktree) : null;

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
    deps.onStage?.({ phase: "start", cardId, stage, attempt, model: stageConfig.model, resumed: !!resume });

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
        workDir: code ? code.ws.worktree : runDir,
        readableDirs: code ? [runDir] : [],
        writableDirs,
        ...(code && capabilities.includes("bash") ? { sandbox: sandboxPaths(board, code.ws.gitCommonDir) } : {}),
        ...(needsBrowser
          ? {
              browser: {
                profileDir: board.browserProfileDir,
                outputDir: join(runDir, "browser"),
                headless: config.browser.headless,
                channel: config.browser.channel,
                ...(step.allowOnce ? { allowOnce: true } : {}),
              },
            }
          : {}),
        capabilities,
        model: stageConfig.model,
        systemPrompt: systemPromptFor(stage, card.fm.type, { executor: stageConfig.executor }),
        prompt: userPromptFor(stage, {
          fm: card.fm,
          body: card.body,
          progress: readProgress(runDir),
          priorOutputs,
          notes: step.notes,
          attempt,
          ...(card.fm.type === "research"
            ? { cardDrafts: stage === "verify" ? draftsCheckSection(board, config, runDir) : cardFormatSection(board, config) }
            : {}),
          ...(code ? {
            code: {
              repo: code.ws.repo,
              branch: code.ws.branch,
              base: code.ws.base,
              worktree: code.ws.worktree,
              runDir,
              test: code.entry.test,
              ...(stage === "verify" ? { changes: git(code.ws.worktree, ["diff", "--stat", code.ws.base, "HEAD"]) || "(no changes)" } : {}),
            },
          } : {}),
        }),
        resume: resume && { ...resume, priorCostUsd: state.sessions[resume.sessionId]?.costUsd ?? 0 },
        outputSchema: toJsonSchema(def.schema),
        limits: { maxTurns: remaining.turns, maxUsd: remaining.usd },
        signal: stageController.signal,
        onEvent: (event) => {
          log.write({ attempt, msg: event });
          deps.onEvent?.(stage, event, cardId);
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
      releaseBrowser();
    }
    if (result.stoppedProcesses) {
      const n = result.stoppedProcesses;
      progress({ stage, attempt, outcome: "cleanup", summary: `Stopped ${n} ${n === 1 ? "process" : "processes"} the stage left running (a dev server or the like).` });
    }
    if (result.allowedOnce) {
      progress({ stage, attempt, outcome: "allowed once", summary: `Went ahead with ${result.allowedOnce.command}, as you allowed.` });
    }
    if (code && verifyHead && currentBranch(code.ws.worktree) === code.ws.branch) {
      try {
        if (restoreTo(code.ws.worktree, verifyHead, code.ws.setupPaths).changed) {
          progress({ stage, attempt, outcome: "restored", summary: "Verify left changes in the worktree; Tequio put it back to the implemented commit." });
        }
      } catch (err) {
        result = { ...result, outcome: "error", errors: [`Couldn't restore the worktree after Verify: ${(err as Error).message}`] };
      }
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
      const r: StageReport = { phase: "end", cardId, stage, attempt, outcome, turns: result.turns, costUsd: result.costUsd };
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

    if (code) {
      const on = currentBranch(code.ws.worktree);
      if (on !== code.ws.branch) {
        report("needs_input");
        waitForBranch(step, code.ws, on, sessionId);
        return;
      }
    }
    if (result.outcome === "blocked") {
      const b = result.blocked ?? { command: "(not recorded)", reason: result.errors.join("; ") };
      const question = b.allowable
        ? `Stopped before an outward action in the browser: ${b.command} (${b.reason}). Allow it once, answer to let the agent continue without it, or cancel the card.`
        : `Stopped before an outward action: \`${b.command}\` (${b.reason}). Tequio never runs these. Answer to let the agent continue without it, or cancel the card.`;
      state.pending = {
        kind: "answer",
        stage,
        attempt,
        sessionId,
        question,
        reason: "blocked",
        stopped: `${b.command} (${b.reason})`,
        allowable: b.allowable ?? false,
      };
      save();
      stageProgress("blocked", question);
      wait("answer", question);
      report("blocked");
      return;
    }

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
      if (executor.name === "opencode") {
        // Free models can vanish or hit limits: wait for the person (Retry, or Run on Claude) instead of failing or looping.
        const question = `OpenCode (${stageConfig.model}) couldn't finish ${stage}: ${text.replace(/^\w+ failed: /, "")} Retry it, or run this stage on Claude.`;
        state.pending = { kind: "executor", step: { stage, attempt, notes: step.notes }, executor: executor.name, model: stageConfig.model, error: text };
        save();
        stageProgress("executor failed", text);
        wait("executor", question);
        report(outcome);
        return;
      }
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
      state.pending = { kind: "answer", stage, attempt, sessionId, question, reason: "question" };
      save();
      stageProgress("needs input", `${envelope.summary}\n\nQuestion: ${question}`);
      wait("answer", question);
      report("needs_input");
      return;
    }

    if (code && stage === "verify" && !(envelope as VerifyEnvelope).tests?.length) {
      failWith("verify did not report the tests it ran; code cards must list them in tests. Retry runs Verify again.", "invalid_output");
      return;
    }
    let output = envelope.output_markdown;
    let summary = envelope.summary;
    if (code && stage === "implement") {
      let commit: string | null;
      try {
        commit = commitAll(code.ws.worktree, `${cardId}: ${card.fm.title} (implement attempt ${attempt})\n\nTequio-Card: ${cardId}`, code.ws.setupPaths);
        writeFileSync(join(runDir, "branch.md"), branchSummary(code.ws.worktree, { branch: code.ws.branch, base: code.ws.base, repo: code.ws.repo }));
      } catch (err) {
        failWith(`Couldn't commit the change: ${(err as Error).message}`, "error");
        return;
      }
      const line = commit
        ? `Committed ${commit.slice(0, 12)} to branch ${code.ws.branch}.`
        : `Nothing changed in the worktree, so there was nothing to commit to ${code.ws.branch}.`;
      output = `${output.trimEnd()}\n\n---\n\n${line} The commits and diff are in branch.md.\n`;
      summary = `${summary.trimEnd()}\n\n${line}`;
    }

    const outPath = join(runDir, def.outputFile);
    const backup = join(runDir, def.outputFile.replace(/\.md$/, `.attempt-${attempt - 1}.md`));
    if (attempt > 1 && existsSync(outPath) && !existsSync(backup)) copyFileSync(outPath, backup);
    writeFileSync(outPath, output.endsWith("\n") ? output : `${output}\n`);

    const judged = stage === "verify" ? judgeVerify(envelope as VerifyEnvelope, card.fm.type) : undefined;
    const verdict = judged ? (judged.pass ? "pass" : "fail") : undefined;
    if (judged?.rejected.length) summary = `${summary.trimEnd()}\n\n${judged.rejected.join("\n")}`;
    stageProgress(verdict === "fail" ? "verify failed" : "done", summary);
    report(verdict === "fail" ? "verify_failed" : "completed");
    const left = judged?.left ?? [];
    const leftNote = left.length
      ? `\n\nThese criteria need an action Tequio never takes, so they are left for the person. Don't attempt them or work around them:\n\n${leftForPersonText(left)}`
      : "";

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
      state.pending = { kind: "review", attempt, ...(left.length ? { leftForPerson: left } : {}) };
      save();
      const text = left.length
        ? `All other criteria passed. Ready for your review. Left for you:\n\n${leftForPersonText(left)}`
        : "All criteria passed. Ready for your review.";
      progress({ stage: "run", outcome: "review", summary: text });
      updateCard(cardPath, { status: "review", stage: "verify", waiting_for: null, question: null });
      return;
    } else if (state.verifyRetries < config.verify.max_retries) {
      state.verifyRetries += 1;
      state.implementAttempt += 1;
      state.next = {
        stage: "implement",
        attempt: state.implementAttempt,
        notes: [{ heading: NOTE_HEADINGS.verifyFindings, text: `The last result failed verification. Address every failed criterion below.${leftNote}\n\n${envelope.output_markdown}` }],
      };
    } else {
      const n = config.verify.max_retries;
      const text = `Verify still fails after ${n} ${n === 1 ? "retry" : "retries"}. See verify.md.`;
      state.pending = { kind: "verify", attempt, ...(left.length ? { leftForPerson: left } : {}) };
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

    while (state.next && !signal.aborted && !waitingForBrowser) await runStep(state.next);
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
