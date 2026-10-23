import type { Stage } from "../types.js";
import type { Executor, StageRequest, StageResult } from "./types.js";

/** One scripted response. Missing fields fall back to a successful default. */
export type FakeStep =
  | (Partial<StageResult> & { events?: unknown[]; throws?: Error })
  | ((req: StageRequest) => Partial<StageResult> & { events?: unknown[]; throws?: Error });

/**
 * Keys are a stage ("verify") or a stage and attempt ("verify#2"). An array
 * value is consumed one entry per call; its last entry repeats.
 */
export type FakeScript = Partial<Record<Stage | `${Stage}#${number}`, FakeStep | FakeStep[]>>;

export function defaultFakeOutput(req: StageRequest): Record<string, unknown> {
  const base = {
    status: "done",
    summary: `Fake ${req.stage} stage (attempt ${req.attempt}); no model was called.`,
    output_markdown: `# Fake ${req.stage}\n\nPlaceholder ${req.stage} output for card ${req.cardId}, written by the fake executor.\n`,
  };
  if (req.stage !== "verify") return base;
  return {
    ...base,
    verdict: "pass",
    criteria: [{ criterion: "(fake) all criteria", pass: true, evidence: "Fake executor always passes." }],
  };
}

/** Scripted executor for tests and free dry runs. Records every request. */
export class FakeExecutor implements Executor {
  readonly name = "fake" as const;
  readonly requests: StageRequest[] = [];
  private readonly calls = new Map<string, number>();

  constructor(private readonly script: FakeScript = {}) {}

  async runStage(req: StageRequest): Promise<StageResult> {
    this.requests.push(req);
    const key = (`${req.stage}#${req.attempt}` in this.script ? `${req.stage}#${req.attempt}` : req.stage) as keyof FakeScript;
    let entry = this.script[key];
    if (Array.isArray(entry)) {
      const n = this.calls.get(key) ?? 0;
      this.calls.set(key, n + 1);
      entry = entry[Math.min(n, entry.length - 1)];
    }
    const step = typeof entry === "function" ? entry(req) : (entry ?? {});
    for (const event of step.events ?? [{ type: "fake", stage: req.stage, attempt: req.attempt }]) req.onEvent(event);
    if (step.throws) throw step.throws;
    const outcome = step.outcome ?? "completed";
    return {
      outcome,
      output: "output" in step ? step.output : outcome === "completed" ? defaultFakeOutput(req) : undefined,
      turns: step.turns ?? 1,
      costUsd: step.costUsd ?? 0,
      costReported: step.costReported ?? step.costUsd !== undefined,
      sessionId: step.sessionId,
      partialText: step.partialText,
      errors: step.errors ?? [],
    };
  }
}
