import type { Stage } from "../types.js";
import type { Executor, StageRequest, StageResult } from "./types.js";

type FakeFields = Partial<StageResult> & { events?: unknown[]; throws?: Error };

/** One scripted response. Missing fields fall back to a successful default. */
export type FakeStep = FakeFields | ((req: StageRequest) => FakeFields | Promise<FakeFields>);

/**
 * Keys, most specific first: "verify@resume" (a resumed call), "verify#2"
 * (attempt 2), "verify". An array value is consumed one entry per call; its
 * last entry repeats.
 */
export type FakeScript = Partial<Record<Stage | `${Stage}#${number}` | `${Stage}@resume`, FakeStep | FakeStep[]>>;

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
    // Code cards (Verify has Bash) report the tests they ran.
    ...(req.capabilities.includes("bash") ? { tests: [{ command: "(fake) test command", exit_code: 0, summary: "Not run: fake executor." }] } : {}),
  };
}

/** Scripted executor for tests and free dry runs. Records every request. */
export class FakeExecutor implements Executor {
  readonly name = "fake" as const;
  readonly requests: StageRequest[] = [];
  readonly supportsResume: boolean;
  private readonly calls = new Map<string, number>();
  private sessions = 0;

  private readonly delayMs: number;

  constructor(
    private readonly script: FakeScript = {},
    opts: { supportsResume?: boolean; delayMs?: number } = {},
  ) {
    this.supportsResume = opts.supportsResume ?? true;
    this.delayMs = opts.delayMs ?? 0;
  }

  /** Wait like a real stage would (for demos), ending early if the stage is aborted. */
  private pause(signal: AbortSignal): Promise<void> {
    if (!this.delayMs || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, this.delayMs);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }

  async runStage(req: StageRequest): Promise<StageResult> {
    this.requests.push(req);
    const keys = [...(req.resume ? [`${req.stage}@resume`] : []), `${req.stage}#${req.attempt}`, req.stage];
    const key = (keys.find((k) => k in this.script) ?? req.stage) as keyof FakeScript;
    let entry = this.script[key];
    if (Array.isArray(entry)) {
      const n = this.calls.get(key) ?? 0;
      this.calls.set(key, n + 1);
      entry = entry[Math.min(n, entry.length - 1)];
    }
    // Like the real SDK, the session id is known (from init) before the stage does any work.
    const startedSession = req.resume?.sessionId ?? `fake-session-${++this.sessions}`;
    req.onSession?.(startedSession);
    const step = typeof entry === "function" ? await entry(req) : (entry ?? {});
    const sessionId = step.sessionId ?? startedSession;
    const say = (text: string, tool?: { name: string; input: Record<string, unknown> }) => ({
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text }, ...(tool ? [{ type: "tool_use", ...tool }] : [])] },
    });
    const events = step.events ?? [
      say(`Fake ${req.stage} stage${req.resume ? " (resumed)" : ""}: reading the card.`, { name: "Read", input: { file_path: "PROGRESS.md" } }),
    ];
    for (const event of events) req.onEvent(event);
    await this.pause(req.signal);
    if (!step.events) req.onEvent(say("Writing the answer.", { name: "StructuredOutput", input: {} }));
    if (step.throws) throw step.throws;

    const outcome = req.signal.aborted ? "cancelled" : (step.outcome ?? "completed");
    const costUsd = step.costUsd ?? 0;
    return {
      outcome,
      output: "output" in step ? step.output : outcome === "completed" ? defaultFakeOutput(req) : undefined,
      turns: step.turns ?? 1,
      costUsd,
      costReported: step.costReported ?? step.costUsd !== undefined,
      sessionId,
      sessionCostUsd: step.sessionCostUsd ?? (req.resume?.priorCostUsd ?? 0) + costUsd,
      partialText: step.partialText,
      ...(step.blocked ? { blocked: step.blocked } : {}),
      ...(step.allowedOnce ? { allowedOnce: step.allowedOnce } : {}),
      ...(step.tokens ? { tokens: step.tokens } : {}),
      errors: step.errors ?? (outcome === "cancelled" ? ["Cancelled."] : []),
    };
  }
}
