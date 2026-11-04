import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { BudgetSchema } from "./config.js";
import { atomicWrite } from "./fsutil.js";
import { PERSON_ACTIONS } from "./stages/envelope.js";
import { STAGES, TequioError } from "./types.js";

/** An extra section for a fresh-session prompt: reviewer feedback, verify findings, an earlier Q&A. */
const NoteSchema = z.object({ heading: z.string(), text: z.string() });
export type Note = z.infer<typeof NoteSchema>;

/**
 * One unit of work: run `stage` as `attempt`. With `resume`, the stage's
 * earlier session continues with `message`; if that session can't be resumed,
 * the stage starts fresh and `notes` carry what the resumed session would have known.
 */
const StepSchema = z.object({
  stage: z.enum(STAGES),
  attempt: z.number().int().positive(),
  resume: z.object({ sessionId: z.string(), message: z.string() }).optional(),
  notes: z.array(NoteSchema).default([]),
  /** The person allowed one stopped browser action for this run of the stage. */
  allowOnce: z.boolean().optional(),
});
export type Step = z.infer<typeof StepSchema>;

/** Acceptance criteria only the person can meet (a git push, sending an email), from the last Verify. */
const LeftForPersonSchema = z.array(z.object({ criterion: z.string(), action: z.enum(PERSON_ACTIONS), todo: z.string() }));

/** Why the card stopped, and what it needs to continue. */
const PendingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("plan_approval"), stage: z.literal("plan"), attempt: z.number().int(), sessionId: z.string().optional() }),
  z.object({
    kind: z.literal("answer"),
    stage: z.enum(STAGES),
    attempt: z.number().int(),
    sessionId: z.string().optional(),
    question: z.string(),
    /** question: the agent asked. blocked: Tequio stopped an outward action. branch: the worktree left its branch. */
    reason: z.enum(["question", "blocked", "branch"]).default("question"),
    /** For "blocked": the command that was stopped and why, for the resumed session. */
    stopped: z.string().optional(),
    /** For "blocked": a browser action the person may allow once (shell actions never are). */
    allowable: z.boolean().optional(),
  }),
  // `then` is the step to run once the budget allows it.
  z.object({ kind: z.literal("budget"), budgetAtStop: BudgetSchema, then: StepSchema }),
  z.object({ kind: z.literal("verify"), attempt: z.number().int(), leftForPerson: LeftForPersonSchema.optional() }),
  z.object({ kind: z.literal("review"), attempt: z.number().int(), leftForPerson: LeftForPersonSchema.optional() }),
  z.object({ kind: z.literal("failed"), step: StepSchema }),
  // An OpenCode stage failed (a free model vanished, hit a limit, or gave no usable answer); no retry loop.
  z.object({ kind: z.literal("executor"), step: StepSchema, executor: z.string(), model: z.string(), error: z.string() }),
]);
export type Pending = z.infer<typeof PendingSchema>;

/** What the person must still do themselves, for a card at Review or Waiting (verify). */
export function leftForPerson(state: RunState | null | undefined): z.infer<typeof LeftForPersonSchema> {
  const p = state?.pending;
  return p && (p.kind === "review" || p.kind === "verify") ? (p.leftForPerson ?? []) : [];
}

/** A code card's git worktree, created when the card is picked up. */
const CodeWorkspaceSchema = z.object({
  /** The repo's main working tree. */
  repo: z.string(),
  /** Its shared .git directory. */
  gitCommonDir: z.string(),
  branch: z.string(),
  /** The commit the branch started from. */
  base: z.string(),
  worktree: z.string(),
  setupDone: z.boolean(),
  /** Untracked paths the setup command left (e.g. node_modules/ in a repo that doesn't ignore it); never committed. */
  setupPaths: z.array(z.string()).default([]),
});
export type CodeWorkspace = z.infer<typeof CodeWorkspaceSchema>;

const RunStateSchema = z.object({
  version: z.literal(1),
  /** What to run when the card is next picked up (status in_progress with no live run). */
  next: StepSchema.nullable(),
  /** Set while a stage runs, so a crash can resume or restart it. */
  current: z.object({ stage: z.enum(STAGES), attempt: z.number().int(), sessionId: z.string().optional() }).nullable(),
  pending: PendingSchema.nullable(),
  /** Implement/Verify attempt counter; Verify uses the attempt of the Implement it checks. */
  implementAttempt: z.number().int().min(0),
  /** Implement retries spent on the current verify cycle. */
  verifyRetries: z.number().int().min(0),
  /** Last known totals per agent session, to turn cumulative resume totals into per-call spend. */
  sessions: z.record(z.string(), z.object({ stage: z.enum(STAGES), costUsd: z.number(), turns: z.number().int() })),
  feedback: z.array(
    z.object({ kind: z.enum(["revise", "answer", "send_back"]), stage: z.enum(STAGES), text: z.string(), at: z.string() }),
  ),
  code: CodeWorkspaceSchema.optional(),
  /** The draft pull request Tequio opened for the card's branch, when you asked for one. */
  pr: z.object({ url: z.string(), remote: z.string(), branch: z.string(), base: z.string().nullable(), at: z.string() }).optional(),
  /** Card drafts from work/cards/ the person added to the Backlog: each draft file and the id it got. */
  drafts: z.object({ added: z.array(z.object({ file: z.string(), id: z.string() })) }).optional(),
});
export type RunState = z.infer<typeof RunStateSchema>;

export function freshState(): RunState {
  return { version: 1, next: null, current: null, pending: null, implementAttempt: 0, verifyRetries: 0, sessions: {}, feedback: [] };
}

export function statePath(runDir: string): string {
  return join(runDir, "state.json");
}

export function loadState(runDir: string): RunState | null {
  const path = statePath(runDir);
  if (!existsSync(path)) return null;
  const result = RunStateSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!result.success) throw new TequioError(`${path} is invalid: ${result.error.issues[0]?.message}`);
  return result.data;
}

export function saveState(runDir: string, state: RunState): void {
  atomicWrite(statePath(runDir), `${JSON.stringify(state, null, 2)}\n`);
}
