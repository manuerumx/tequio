import type { CardStatus, CardView, WaitingFor } from "../../src/shared/api-types";

export const COLUMN_LABELS: Record<CardStatus, string> = {
  backlog: "Backlog",
  ready: "Ready",
  in_progress: "In progress",
  waiting: "Waiting",
  review: "Review",
  done: "Done",
  failed: "Failed",
};

export const WAITING_LABELS: Record<WaitingFor, string> = {
  plan_approval: "Approve plan",
  answer: "Answer question",
  budget: "Budget reached",
  verify: "Verify failed",
  executor: "OpenCode failed",
};

export function usd(n: number): string {
  return `$${n.toFixed(2)}`;
}

export function needsYouLabel(card: CardView): string | null {
  if (card.status === "review") return "Review";
  if (card.status === "waiting") return card.waitingFor ? WAITING_LABELS[card.waitingFor] : "Needs you";
  return null;
}

/** Share of the budget used, by whichever of turns or dollars is further along. */
export function budgetUsed(card: CardView): number {
  return Math.min(1, Math.max(card.costUsd / card.budget.maxUsd, card.turns / card.budget.maxTurns));
}

/** Drag moves the board allows: Backlog ⇄ Ready. */
export function canDrop(from: CardStatus, to: CardStatus): boolean {
  return (from === "backlog" && to === "ready") || (from === "ready" && to === "backlog");
}

export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

/** The last folder of a repo path, for tiles. */
export function repoName(repo: string): string {
  return repo.replace(/\/+$/, "").split("/").pop() || repo;
}
