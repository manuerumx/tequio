import type { ExecutorName, Stage } from "../types.js";

/**
 * What a stage may do, independent of any executor's tool names. Each executor
 * maps these to its own tools or permission settings.
 */
export type Capability = "read_files" | "write_files" | "web_search" | "web_fetch" | "bash" | "browser";

export interface StageRequest {
  cardId: string;
  stage: Stage;
  attempt: number;
  /** The only directory the session works in: the run folder (or a worktree for code cards). */
  workDir: string;
  /** Subdirectories of workDir the session may write to. Empty unless `write_files` is granted. */
  writableDirs: string[];
  capabilities: Capability[];
  model: string;
  systemPrompt: string;
  prompt: string;
  /** JSON Schema (draft-07) the final answer must match. */
  outputSchema: Record<string, unknown>;
  /** What is left of the card's budget; the session must stop at either. */
  limits: { maxTurns: number; maxUsd: number };
  signal: AbortSignal;
  /** Every raw executor event, for logs/<stage>.jsonl and live progress. */
  onEvent: (event: unknown) => void;
}

export type StageOutcome = "completed" | "turns_exhausted" | "budget_exhausted" | "error";

export interface StageResult {
  outcome: StageOutcome;
  /** The structured answer, unvalidated. Present when outcome is "completed". */
  output?: unknown;
  turns: number;
  costUsd: number;
  /** False when the executor can't report spend (cost is then recorded as $0). */
  costReported: boolean;
  sessionId?: string;
  /** Last assistant text, kept when a stage stops early. */
  partialText?: string;
  errors: string[];
}

export interface Executor {
  readonly name: ExecutorName;
  runStage(req: StageRequest): Promise<StageResult>;
}
