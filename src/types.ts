export const STAGES = ["research", "plan", "implement", "verify"] as const;
export type Stage = (typeof STAGES)[number];

export const STATUSES = [
  "backlog",
  "ready",
  "in_progress",
  "waiting",
  "review",
  "done",
  "failed",
] as const;
export type Status = (typeof STATUSES)[number];

export const CARD_TYPES = ["research", "code", "browse", "mixed"] as const;
export type CardType = (typeof CARD_TYPES)[number];

/** Why a card is in Waiting, i.e. which action it needs from the person. */
export const WAITING_REASONS = ["plan_approval", "answer", "budget", "verify", "executor"] as const;
export type WaitingReason = (typeof WAITING_REASONS)[number];

export const EXECUTOR_NAMES = ["claude", "opencode", "fake"] as const;
export type ExecutorName = (typeof EXECUTOR_NAMES)[number];

/** Error caused by how Tequio was invoked or by board contents; the CLI prints these without a stack trace. */
export class TequioError extends Error {
  override name = "TequioError";
}
