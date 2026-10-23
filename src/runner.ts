import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Board } from "./board.js";
import { effectiveBudget, readCard, stageConfigFor, updateCard, type Card } from "./card.js";
import type { Config } from "./config.js";
import type { Executor, StageResult } from "./executors/types.js";
import { acquireLock } from "./fsutil.js";
import { JsonlLog } from "./log.js";
import { appendProgress, ensureProgress, readProgress } from "./progress.js";
import { STAGE_DEFINITIONS } from "./stages/definitions.js";
import { toJsonSchema, type StageEnvelope, type VerifyEnvelope } from "./stages/envelope.js";
import { systemPromptFor, userPromptFor } from "./stages/prompts.js";
import { TequioError, type ExecutorName, type Stage, type Status } from "./types.js";

export interface RunnerDeps {
  board: Board;
  config: Config;
  getExecutor: (name: ExecutorName) => Executor;
  /** Called with every raw executor event, after it is logged. */
  onEvent?: (stage: Stage, event: unknown) => void;
  /** Called when a stage starts and ends, for CLI progress lines. */
  onStage?: (info: StageReport | { stage: Stage; attempt: number; phase: "start"; model: string }) => void;
  now?: () => Date;
}

export interface StageReport {
  phase: "end";
  stage: Stage;
  attempt: number;
  outcome: StageResult["outcome"] | "invalid_output" | "needs_input" | "verify_failed";
  turns: number;
  costUsd: number;
}

export interface RunSummary {
  cardId: string;
  status: Status;
  stages: StageReport[];
  turns: number;
  costUsd: number;
  question: string | null;
  error: string | null;
}

type StageStep =
  | { kind: "done"; envelope: StageEnvelope | VerifyEnvelope }
  | { kind: "stopped" };

const roundUsd = (n: number) => Math.round(n * 1e6) / 1e6;

export async function runCard(deps: RunnerDeps, id: string, opts: { signal?: AbortSignal } = {}): Promise<RunSummary> {
  const { board, config } = deps;
  const now = deps.now ?? (() => new Date());
  const signal = opts.signal ?? new AbortController().signal;
  const cardPath = board.findCardPath(id);
  const initial = readCard(cardPath);
  const cardId = initial.fm.id;

  if (initial.fm.type !== "research") {
    throw new TequioError(`Card ${cardId} is a ${initial.fm.type} card; Milestone 1 runs research cards only.`);
  }
  if (initial.fm.status !== "ready") {
    throw new TequioError(`Card ${cardId} is ${initial.fm.status}; only ready cards can run.`);
  }

  const runDir = board.runDir(cardId);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  const release = acquireLock(join(runDir, ".lock"), `Card ${cardId}`);
  const reports: StageReport[] = [];

  const finish = (): RunSummary => {
    const { fm } = readCard(cardPath);
    return {
      cardId,
      status: fm.status,
      stages: reports,
      turns: fm.turns,
      costUsd: fm.cost_usd,
      question: fm.question,
      error: fm.error,
    };
  };

  const stopAs = (status: "waiting" | "failed", text: string) =>
    updateCard(cardPath, status === "waiting" ? { status, question: text } : { status, error: text });

  async function runStage(stage: Stage, attempt: number, verifyFindings?: string): Promise<StageStep> {
    const def = STAGE_DEFINITIONS[stage];
    let card: Card = readCard(cardPath);
    const budget = effectiveBudget(config, card.fm);
    const remaining = { turns: budget.max_turns - card.fm.turns, usd: roundUsd(budget.max_usd - card.fm.cost_usd) };
    const budgetLine = (c: Card) =>
      `${c.fm.turns}/${budget.max_turns} turns, $${c.fm.cost_usd.toFixed(2)}/$${budget.max_usd}`;

    if (remaining.turns <= 0 || remaining.usd <= 0) {
      const text = `Budget reached before ${stage}: ${budgetLine(card)}. Raise the card's budget to continue.`;
      appendProgress(runDir, { time: now(), stage, attempt, outcome: "budget stop", summary: text });
      stopAs("waiting", text);
      return { kind: "stopped" };
    }

    const stageConfig = stageConfigFor(config, card.fm, stage);
    const executor = deps.getExecutor(stageConfig.executor);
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
      limits: { maxTurns: remaining.turns, maxUsd: remaining.usd },
    });
    deps.onStage?.({ stage, attempt, phase: "start", model: stageConfig.model });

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
          verifyFindings,
          attempt,
        }),
        outputSchema: toJsonSchema(def.schema),
        limits: { maxTurns: remaining.turns, maxUsd: remaining.usd },
        signal,
        onEvent: (event) => {
          log.write({ attempt, msg: event });
          deps.onEvent?.(stage, event);
        },
      });
    } catch (err) {
      result = { outcome: "error", turns: 0, costUsd: 0, costReported: false, errors: [(err as Error).message] };
    }
    if (signal.aborted && result.outcome === "completed") {
      result = { ...result, outcome: "error", errors: ["Cancelled."] };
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

    const report = (outcome: StageReport["outcome"]) => {
      const r: StageReport = { phase: "end", stage, attempt, outcome, turns: result.turns, costUsd: result.costUsd };
      reports.push(r);
      deps.onStage?.(r);
    };
    const progress = (outcome: string, summary: string) =>
      appendProgress(runDir, { time: now(), stage, attempt, outcome, turns: result.turns, costUsd: result.costUsd, summary });

    if (result.outcome === "turns_exhausted" || result.outcome === "budget_exhausted") {
      if (result.partialText) writeFileSync(join(runDir, `${stage}.partial.md`), result.partialText);
      const text = `Budget reached during ${stage}: ${budgetLine(card)}. Raise the card's budget to continue.`;
      progress("budget stop", `${text}${result.partialText ? ` Partial output saved to ${stage}.partial.md.` : ""}`);
      stopAs("waiting", text);
      report(result.outcome);
      return { kind: "stopped" };
    }
    if (result.outcome === "error") {
      const text = `${stage} failed: ${result.errors.join("; ") || "unknown error"}`;
      progress("failed", text);
      stopAs("failed", text);
      report("error");
      return { kind: "stopped" };
    }

    const parsed = def.schema.safeParse(result.output);
    if (!parsed.success) {
      const text = `${stage} returned an answer that does not match the stage schema: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"} ${i.message}`)
        .join("; ")}`;
      progress("failed", text);
      stopAs("failed", text);
      report("invalid_output");
      return { kind: "stopped" };
    }
    const envelope = parsed.data as StageEnvelope | VerifyEnvelope;

    const outPath = join(runDir, def.outputFile);
    if (attempt > 1 && existsSync(outPath)) {
      copyFileSync(outPath, join(runDir, def.outputFile.replace(/\.md$/, `.attempt-${attempt - 1}.md`)));
    }
    writeFileSync(outPath, envelope.output_markdown.endsWith("\n") ? envelope.output_markdown : `${envelope.output_markdown}\n`);

    if (envelope.status === "needs_input") {
      const question = envelope.question?.trim() || `The ${stage} stage needs input but did not say what.`;
      progress("needs input", `${envelope.summary}\n\nQuestion: ${question}`);
      stopAs("waiting", question);
      report("needs_input");
      return { kind: "stopped" };
    }

    const verdict = stage === "verify" ? (envelope as VerifyEnvelope).verdict : undefined;
    progress(verdict === "fail" ? "verify failed" : "done", envelope.summary);
    report(verdict === "fail" ? "verify_failed" : "completed");
    return { kind: "done", envelope };
  }

  try {
    ensureProgress(runDir, cardId, initial.fm.title);
    updateCard(cardPath, { status: "in_progress", stage: null, question: null, error: null });
    appendProgress(runDir, { time: now(), stage: "run", outcome: "started", summary: "Card picked up from Ready." });

    for (const stage of ["research", "plan"] as const) {
      if ((await runStage(stage, 1)).kind === "stopped") return finish();
    }

    let findings: string | undefined;
    for (let attempt = 1; ; attempt++) {
      if ((await runStage("implement", attempt, findings)).kind === "stopped") return finish();
      const verify = await runStage("verify", attempt);
      if (verify.kind === "stopped") return finish();
      if ((verify.envelope as VerifyEnvelope).verdict === "pass") {
        updateCard(cardPath, { status: "review", stage: "verify" });
        appendProgress(runDir, { time: now(), stage: "run", outcome: "review", summary: "All criteria passed. Ready for your review." });
        return finish();
      }
      const retriesUsed = attempt - 1;
      if (retriesUsed >= config.verify.max_retries) {
        const text = `Verify still fails after ${config.verify.max_retries} ${config.verify.max_retries === 1 ? "retry" : "retries"}. See verify.md.`;
        appendProgress(runDir, { time: now(), stage: "run", outcome: "waiting", summary: text });
        stopAs("waiting", text);
        return finish();
      }
      findings = verify.envelope.output_markdown;
    }
  } catch (err) {
    // Leave the card in a state a person can see, then surface the error.
    try {
      stopAs("failed", `Tequio error: ${(err as Error).message}`);
    } catch {
      // The card file itself may be the problem; nothing more to record.
    }
    throw err;
  } finally {
    release();
  }
}
