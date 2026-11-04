/** Types shared by the server API and the web board. Plain data only. */

import type { LogLine } from "./describe.js";

export type { LogLine };

export const STATUS_ORDER = ["backlog", "ready", "in_progress", "waiting", "review", "done", "failed"] as const;
export type CardStatus = (typeof STATUS_ORDER)[number];
export type Stage = "research" | "plan" | "implement" | "verify";
export type WaitingFor = "plan_approval" | "answer" | "budget" | "verify" | "executor";

export interface CardView {
  id: string;
  title: string;
  type: "research" | "code" | "browse" | "mixed";
  status: CardStatus;
  stage: Stage | null;
  waitingFor: WaitingFor | null;
  question: string | null;
  error: string | null;
  costUsd: number;
  turns: number;
  budget: { maxTurns: number; maxUsd: number };
  /** The card's own setting: null means it follows config. */
  gatePlan: boolean | null;
  /** What applies: the card's setting, or config's when null. */
  gatePlanEffective: boolean;
  /** A live process is running this card now. */
  running: boolean;
  /** Waiting or Review: the card is waiting on the person. */
  needsYou: boolean;
  /** The body says more than the new-card template (see taskWritten). */
  taskWritten: boolean;
  /** CLI equivalent of what the card needs next. */
  hint: string | null;
  /** Code cards: the repo, as written on the card. */
  repo: string | null;
  /** Code cards: the branch, once the card has been picked up. */
  branch: string | null;
  /** When waiting for an answer: whether the agent asked, Tequio stopped an outward action, or the worktree left its branch. */
  answerKind: "question" | "blocked" | "branch" | null;
  /** A stopped browser action the person may allow once. */
  canAllowOnce: boolean;
  /** At Review or Waiting (verify): criteria only the person can meet (a git push, sending an email), and what to do. */
  leftForYou: { criterion: string; action: string; todo: string }[];
  /** Code cards: the draft pull request Tequio opened for the branch. */
  pr: { url: string } | null;
  /** Code cards at Review or Done in a repo with `pr` in repos.allow, with no pull request yet. */
  canOpenPr: boolean;
  /** Card drafts the card's agents wrote to work/cards/: not added yet, invalid, and the ids of those added. */
  drafts: { pending: number; invalid: number; added: string[] } | null;
  /** At Review or Done with valid drafts not added yet. */
  canAddDrafts: boolean;
  /** The card's next stage needs the browser, which someone else has: who. */
  waitingForBrowser: string | null;
  /** Who runs the card's Research: "claude" or "opencode/<model>". */
  researchExecutor: string;
  /** Who runs the card's Implement: "claude" or "opencode/<model>". */
  implementExecutor: string;
  updatedAt: string;
}

export interface RunFile {
  name: string;
  /** Output files in pipeline order first, then the branch summary, earlier attempts and partials. */
  kind: "output" | "branch" | "progress" | "attempt" | "partial";
  size: number;
  updatedAt: string;
}

export interface CardDetail extends CardView {
  body: string;
  bodyHash: string;
  path: string;
  files: RunFile[];
  logs: Stage[];
  attempts: { implement: number; verifyRetries: number; maxVerifyRetries: number };
  /** Code cards, once picked up: where the work is. */
  code: { repo: string; branch: string; base: string; worktree: string; worktreeExists: boolean } | null;
}

/** A repo code cards may use (repos.allow in config.yaml). */
export interface RepoOption {
  /** As written in config.yaml; what a new card's repo is set to. */
  label: string;
  path: string;
  test: string | null;
}

export interface BoardResponse {
  root: string;
  cards: CardView[];
  vault: string | null;
  defaultGatePlan: boolean;
  repos: RepoOption[];
  /** opencode.models from config.yaml: free models a card's Research may use. */
  opencodeModels: string[];
  /** config.yaml has an error (a hand edit); the board and dispatcher keep the last good settings. */
  configError: string | null;
  /** Files in cards/ the board isn't showing: a name that isn't NNNN-title.card.md, or a card that doesn't parse. */
  skippedFiles: SkippedFile[];
}

export interface SkippedFile {
  name: string;
  reason: string;
}

/** What "Add draft cards to Backlog" would do. */
export interface DraftsPreview {
  cardId: string;
  cards: {
    file: string;
    id: string;
    /** The draft's own id, when Tequio renumbered it. */
    from: string | null;
    title: string;
    type: CardView["type"];
    repo: string | null;
    research: string;
    implement: string;
  }[];
  invalid: { file: string; reason: string }[];
  added: { file: string; id: string }[];
  renumbered: boolean;
}

/** One `tequio compare` run of a card. */
export interface CompareRun {
  name: string;
  running: boolean;
  files: ("compare.md" | "research.claude.md" | "research.opencode.md")[];
}

export type BoardEvent =
  | { type: "card"; id: string; card: CardView | null }
  | { type: "run"; id: string; file: string }
  | { type: "config" }
  /** A file in cards/ that isn't a card file appeared, changed or went away. */
  | { type: "files" };

export type ActionName = "approve" | "revise" | "answer" | "allow" | "send-back" | "retry" | "use-claude" | "cancel" | "reset";

export interface ActionResponse {
  message: string;
  card: CardView;
}

export interface ApiError {
  error: string;
}

/** What opening a pull request would send, shown before you confirm. */
export interface PrPreview {
  remote: string;
  remoteUrl: string;
  /** owner/name on GitHub. */
  repo: string;
  branch: string;
  /** null: the repo's default branch. */
  base: string | null;
  commits: number;
  title: string;
  body: string;
  /** At Review, opening the PR also approves the card. */
  approves: boolean;
}

/** Board-wide settings, as the Settings page edits them; each section is saved on its own. */
export interface SettingsValues {
  general: { planGate: boolean; maxTurns: number; maxUsd: number; concurrency: number; verifyRetries: number };
  stages: Record<Stage, { executor: string; model: string }>;
  /** As written in config.yaml (paths may be relative or use ~). */
  repos: { path: string; setup: string | null; test: string | null; pr: { remote: string | null; base: string | null } | null }[];
  opencode: { models: string[] };
  browser: { headless: boolean; channel: "chrome" | "msedge" };
  notes: { vault: string | null };
}
export type SettingsSection = keyof SettingsValues;

export interface SettingsResponse {
  /** Changes whenever config.yaml does; a save with an older one is refused. */
  version: string;
  path: string;
  values: SettingsValues;
  claudeModels: string[];
}
