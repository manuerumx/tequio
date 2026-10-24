import type { ExecutorName, Stage } from "../types.js";

/**
 * What a stage may do, independent of any executor's tool names. Each executor
 * maps these to its own tools or permission settings.
 */
export type Capability = "read_files" | "write_files" | "web_search" | "web_fetch" | "bash" | "browser" | "browser_read";

export interface StageRequest {
  cardId: string;
  stage: Stage;
  attempt: number;
  /** The directory the session works in: the run folder, or the card's worktree for code cards. */
  workDir: string;
  /** Other directories the session may read (a code card's run folder). */
  readableDirs?: string[];
  /** Directories the session may write to. Empty unless `write_files` is granted. */
  writableDirs: string[];
  /**
   * Required with `bash`: shell commands run sandboxed, with no network, writes
   * only to workDir and temp, and these paths unreadable or unwritable.
   */
  sandbox?: { denyRead: string[]; denyWrite: string[] };
  /**
   * Required with `browser` or `browser_read`: Tequio's browser profile, where
   * its files go, and whether the person allowed one stopped action.
   */
  browser?: {
    profileDir: string;
    outputDir: string;
    headless: boolean;
    channel: string;
    /** The person allowed one outward action (Allow once); the first one in this call goes through. */
    allowOnce?: boolean;
  };
  capabilities: Capability[];
  model: string;
  systemPrompt: string;
  /** The full stage prompt for a fresh session. */
  prompt: string;
  /**
   * Continue an earlier session with `message` instead of starting fresh.
   * `priorCostUsd` is that session's last known total, so the executor can
   * report only this call's spend.
   */
  resume?: { sessionId: string; message: string; priorCostUsd: number };
  /** JSON Schema (draft-07) the final answer must match. */
  outputSchema: Record<string, unknown>;
  /** What is left of the card's budget; the session must stop at either. */
  limits: { maxTurns: number; maxUsd: number };
  signal: AbortSignal;
  /** Every raw executor event, for logs/<stage>.jsonl and live progress. */
  onEvent: (event: unknown) => void;
  /** Called as soon as the session id is known, so a crash can resume it. */
  onSession?: (sessionId: string) => void;
}

export type StageOutcome =
  | "completed"
  | "turns_exhausted"
  | "budget_exhausted"
  | "error"
  /** The signal was aborted; the session may be resumed later. */
  | "cancelled"
  /** `resume` was requested but the session doesn't exist; start fresh instead. */
  | "resume_failed"
  /** The agent tried an outward or irreversible action; the stage stopped before it ran. */
  | "blocked";

export interface StageResult {
  outcome: StageOutcome;
  /** The structured answer, unvalidated. Present when outcome is "completed". */
  output?: unknown;
  /** Turns and spend of this call only, not of earlier calls in a resumed session. */
  turns: number;
  costUsd: number;
  /** False when the executor can't report spend (cost is then recorded as $0). */
  costReported: boolean;
  sessionId?: string;
  /** The session's running total after this call, for the next resume. */
  sessionCostUsd?: number;
  /** Last assistant text, kept when a stage stops early. */
  partialText?: string;
  /** What was stopped, when outcome is "blocked". `allowable`: the person may allow it once. */
  blocked?: { command: string; reason: string; allowable?: boolean };
  /** Tokens the session used in this call, when the executor reports them. */
  tokens?: { input: number; output: number };
  /** Spend the executor reported but Tequio records as $0 (OpenCode's free models). */
  reportedCostUsd?: number;
  /** Processes the stage left running (a dev server, a watcher) that Tequio stopped afterwards. */
  stoppedProcesses?: number;
  /** The outward action that went through on the person's Allow once. */
  allowedOnce?: { command: string; reason: string };
  errors: string[];
}

export interface Executor {
  readonly name: ExecutorName;
  /** Whether `StageRequest.resume` is honored; if not, the runner always starts fresh. */
  readonly supportsResume: boolean;
  runStage(req: StageRequest): Promise<StageResult>;
}
