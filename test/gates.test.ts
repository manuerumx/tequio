import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { answer, approve, nextActionHint, resumeIfBudgetRaised, retry, revise, sendBack, setBudget } from "../src/actions.js";
import { readCard, updateCard } from "../src/card.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { defaultFakeOutput, FakeExecutor, type FakeScript } from "../src/executors/fake.js";
import type { StageRequest } from "../src/executors/types.js";
import { runCard } from "../src/runner.js";
import { NOTE_HEADINGS } from "../src/stages/prompts.js";
import { loadState, saveState, freshState } from "../src/state.js";
import { PRD_CARD, tempBoard, tempDir, writeCard } from "./helpers.js";

/** The PRD card has gate_plan: true. */
function setup(script: FakeScript = {}, opts: { config?: Partial<Config>; card?: string; supportsResume?: boolean } = {}) {
  const board = tempBoard();
  const cardPath = writeCard(board, opts.card ?? PRD_CARD);
  const fake = new FakeExecutor(script, { supportsResume: opts.supportsResume });
  const config: Config = { ...DEFAULT_CONFIG, ...opts.config };
  const ctx = { board, config, now: () => new Date("2026-10-23T12:00:00Z") };
  const run = (signal?: AbortSignal) => runCard({ ...ctx, getExecutor: () => fake }, "7", { signal });
  const runDir = board.runDir("0007");
  const fm = () => readCard(cardPath).fm;
  const state = () => loadState(runDir)!;
  const calls = () => fake.requests.map((r) => `${r.stage}#${r.attempt}${r.resume ? "@resume" : ""}`);
  return { board, cardPath, fake, run, runDir, ctx, fm, state, calls };
}

const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
const needsInput = (question: string, extra: Record<string, unknown> = {}) => (req: StageRequest) => ({
  output: { ...defaultFakeOutput(req), status: "needs_input", question },
  ...extra,
});
const verifyFail = (req: StageRequest) => ({
  output: { ...defaultFakeOutput(req), output_markdown: "Criterion 1 fails.", verdict: "fail", criteria: [] },
});

describe("plan gate", () => {
  it("stops after Plan and continues to Review on approve", async () => {
    const t = setup();
    const first = await t.run();
    expect(first).toMatchObject({ status: "waiting", waitingFor: "plan_approval", question: "Plan ready for your approval (plan.md)." });
    expect(t.calls()).toEqual(["research#1", "plan#1"]);
    expect(existsSync(join(t.runDir, "plan.md"))).toBe(true);
    expect(t.state().pending).toMatchObject({ kind: "plan_approval", attempt: 1, sessionId: "fake-session-2" });
    expect(nextActionHint(t.fm())).toBe('tequio approve 0007, or tequio revise 0007 "<changes>"');

    expect(approve(t.ctx, "7")).toMatch(/^Plan approved\. Card 0007 is queued/);
    expect(t.fm()).toMatchObject({ status: "in_progress", waiting_for: null, question: null });
    expect(t.state().next).toMatchObject({ stage: "implement", attempt: 1 });

    const second = await t.run();
    expect(second.status).toBe("review");
    expect(t.calls()).toEqual(["research#1", "plan#1", "implement#1", "verify#1"]);
    expect(read(t.runDir, "PROGRESS.md")).toContain("run · plan approved");
  });

  it("redoes the plan in the same session on revise, then stops at the gate again", async () => {
    const t = setup();
    await t.run();
    revise(t.ctx, "7", "Add a cost table.");
    const res = await t.run();
    expect(res.waitingFor).toBe("plan_approval");
    expect(t.calls()).toEqual(["research#1", "plan#1", "plan#2@resume"]);
    const req = t.fake.requests[2]!;
    expect(req.resume).toMatchObject({ sessionId: "fake-session-2" });
    expect(req.resume!.message).toContain("Add a cost table.");
    expect(existsSync(join(t.runDir, "plan.attempt-1.md"))).toBe(true);
    expect(t.state().feedback).toEqual([expect.objectContaining({ kind: "revise", text: "Add a cost table." })]);
  });

  it("is skipped when the card turns it off, but plan.md is still written", async () => {
    const t = setup({}, { card: PRD_CARD.replace("gate_plan: true", "gate_plan: false") });
    expect((await t.run()).status).toBe("review");
    expect(existsSync(join(t.runDir, "plan.md"))).toBe(true);
  });

  it("follows config when the card doesn't say", async () => {
    const card = PRD_CARD.replace("gate_plan: true", "gate_plan: null");
    expect((await setup({}, { card, config: { gates: { plan: false } } }).run()).status).toBe("review");
    expect((await setup({}, { card }).run()).waitingFor).toBe("plan_approval");
  });
});

describe("questions", () => {
  const noGate = PRD_CARD.replace("gate_plan: true", "gate_plan: false");

  it("waits for an answer, then resumes the same session with it", async () => {
    const t = setup(
      { research: [needsInput("Self-hosted only, or is managed OK?", { costUsd: 0.3 }), { costUsd: 0.2 }] },
      { card: noGate },
    );
    const first = await t.run();
    expect(first).toMatchObject({ status: "waiting", waitingFor: "answer", question: "Self-hosted only, or is managed OK?" });
    expect(existsSync(join(t.runDir, "research.md"))).toBe(false);
    expect(nextActionHint(t.fm())).toBe('tequio answer 0007 "<your answer>"');

    answer(t.ctx, "7", "Self-hosted only.");
    const second = await t.run();
    expect(second.status).toBe("review");
    const resumed = t.fake.requests[1]!;
    expect(resumed.resume).toEqual({
      sessionId: "fake-session-1",
      message: expect.stringContaining("The person answered: Self-hosted only."),
      priorCostUsd: 0.3,
    });
    expect(t.fm().cost_usd).toBe(0.5);
    expect(t.state().sessions["fake-session-1"]).toMatchObject({ stage: "research", costUsd: 0.5, turns: 2 });
  });

  it("starts fresh with the Q&A in the prompt when the executor can't resume", async () => {
    const t = setup({ research: [needsInput("Which region?"), {}] }, { card: noGate, supportsResume: false });
    await t.run();
    answer(t.ctx, "7", "eu-west");
    await t.run();
    const fresh = t.fake.requests[1]!;
    expect(fresh.resume).toBeUndefined();
    expect(fresh.prompt).toContain(`## ${NOTE_HEADINGS.earlierAnswer}`);
    expect(fresh.prompt).toContain("Answer: eu-west");
  });

  it("falls back to a fresh session when the earlier one can't be found", async () => {
    const t = setup(
      { research: [needsInput("Which region?"), {}], "research@resume": { outcome: "resume_failed", errors: ["No conversation found"] } },
      { card: noGate },
    );
    await t.run();
    answer(t.ctx, "7", "eu-west");
    const res = await t.run();
    expect(res.status).toBe("review");
    expect(t.calls().slice(0, 3)).toEqual(["research#1", "research#1@resume", "research#1"]);
    expect(t.fake.requests[2]!.prompt).toContain("Answer: eu-west");
    expect(read(t.runDir, "PROGRESS.md")).toContain("research · resume failed");
  });
});

describe("budget stops", () => {
  const noGate = PRD_CARD.replace("gate_plan: true", "gate_plan: false");

  it("resumes the stopped stage once the budget is raised", async () => {
    const t = setup({ plan: [{ outcome: "budget_exhausted", costUsd: 4.9, partialText: "half" }, {}] }, { card: noGate });
    const first = await t.run();
    expect(first).toMatchObject({ status: "waiting", waitingFor: "budget" });
    expect(resumeIfBudgetRaised(t.ctx, "7")).toBe(false);

    expect(setBudget(t.ctx, "7", { usd: 10 })).toMatch(/budget: 60 turns, \$10\. .*Resuming the stopped stage/);
    expect(t.fm()).toMatchObject({ status: "in_progress", budget: { max_turns: 60, max_usd: 10 } });
    expect(readFileSync(t.cardPath, "utf8")).toContain("budget: { max_turns: 60, max_usd: 10 }");

    const second = await t.run();
    expect(second.status).toBe("review");
    expect(t.calls()).toEqual(["research#1", "plan#1", "plan#1@resume", "implement#1", "verify#1"]);
    expect(t.fake.requests[2]!.resume!.message).toMatch(/budget was raised/);
  });

  it("stays waiting when the budget is lowered or still has no room", async () => {
    const t = setup({ research: { outcome: "budget_exhausted", costUsd: 5 } }, { card: noGate });
    await t.run();
    updateCard(t.cardPath, { budget: { max_turns: 60, max_usd: 4 } });
    expect(resumeIfBudgetRaised(t.ctx, "7")).toBe(false);
    updateCard(t.cardPath, { budget: { max_turns: 90, max_usd: 5 } }); // more turns, but no money left
    expect(resumeIfBudgetRaised(t.ctx, "7")).toBe(false);
    expect(t.fm().status).toBe("waiting");
  });

  it("validates budget changes", () => {
    const t = setup();
    expect(() => setBudget(t.ctx, "7", {})).toThrow(/--turns and\/or --usd/);
    expect(() => setBudget(t.ctx, "7", { turns: 1.5 })).toThrow(/whole number/);
    expect(() => setBudget(t.ctx, "7", { usd: 0 })).toThrow(/positive/);
  });
});

describe("review", () => {
  const noGate = PRD_CARD.replace("gate_plan: true", "gate_plan: false");

  it("approve moves the card to done and publishes to the vault", async () => {
    const vault = tempDir();
    const t = setup({}, { card: noGate, config: { notes: { vault } } });
    await t.run();
    expect(approve(t.ctx, "7")).toMatch(/^Card 0007 is done\. Published 2 notes to .+\/Tequio\.$/);
    expect(read(t.runDir, "PROGRESS.md")).toContain(`Published to ${join(vault, "Tequio")}`);
    expect(t.fm().status).toBe("done");
    expect(existsSync(join(vault, "Tequio", "0007 Compare vector databases for Distill.md"))).toBe(true);
    expect(read(t.runDir, "PROGRESS.md")).toContain("run · done");
  });

  it("send-back reruns Implement with the comment and the last verify report", async () => {
    const t = setup({}, { card: noGate });
    await t.run();
    sendBack(t.ctx, "7", "Add pricing for the managed tiers.");
    expect(t.state()).toMatchObject({ implementAttempt: 2, verifyRetries: 0 });
    expect((await t.run()).status).toBe("review");
    const impl = t.fake.requests[4]!;
    expect(`${impl.stage}#${impl.attempt}`).toBe("implement#2");
    expect(impl.prompt).toContain(`## ${NOTE_HEADINGS.reviewerFeedback}\n\nAdd pricing for the managed tiers.`);
    expect(impl.prompt).toContain(`## ${NOTE_HEADINGS.verifyFindings}`);
    expect(existsSync(join(t.runDir, "result.attempt-1.md"))).toBe(true);
  });

  it("refuses actions that don't fit the card's state", async () => {
    const t = setup();
    expect(() => approve(t.ctx, "7")).toThrow(/Card 0007 is ready; there is nothing to approve\. Next: tequio run 0007/);
    await t.run();
    expect(() => sendBack(t.ctx, "7", "x")).toThrow(/waiting \(waiting for plan approval\)/);
    expect(() => answer(t.ctx, "7", "x")).toThrow(/nothing to answer/);
  });

  it("refuses to act on a card while it runs", async () => {
    const t = setup();
    await t.run();
    writeFileSync(join(t.runDir, ".lock"), String(process.ppid));
    expect(() => approve(t.ctx, "7")).toThrow(/already running/);
  });
});

describe("verify exhausted", () => {
  const noGate = PRD_CARD.replace("gate_plan: true", "gate_plan: false");

  it("can be accepted as is", async () => {
    const t = setup({ verify: verifyFail }, { card: noGate });
    expect((await t.run()).waitingFor).toBe("verify");
    approve(t.ctx, "7");
    expect(t.fm()).toMatchObject({ status: "review", waiting_for: null });
  });

  it("can be sent back with a fresh retry budget", async () => {
    const t = setup({ verify: [verifyFail, verifyFail, verifyFail, {}] }, { card: noGate });
    await t.run();
    expect(t.state().verifyRetries).toBe(2);
    sendBack(t.ctx, "7", "Compare at least 4 options.");
    expect((await t.run()).status).toBe("review");
    expect(t.calls().filter((c) => c.startsWith("implement"))).toEqual(["implement#1", "implement#2", "implement#3", "implement#4"]);
  });
});

describe("failures", () => {
  it("retry reruns the stage that failed", async () => {
    const t = setup({ plan: [{ outcome: "error", errors: ["overloaded"] }, {}] });
    expect((await t.run()).status).toBe("failed");
    expect(nextActionHint(t.fm())).toBe("tequio retry 0007, or tequio reset 0007");
    retry(t.ctx, "7");
    expect(t.fm()).toMatchObject({ status: "in_progress", error: null });
    expect((await t.run()).waitingFor).toBe("plan_approval");
    expect(t.calls()).toEqual(["research#1", "plan#1", "plan#1"]);
  });
});

describe("interruption and recovery", () => {
  it("pauses on abort and resumes the session on the next run", async () => {
    const controller = new AbortController();
    const t = setup({
      research: [
        async () => {
          controller.abort();
          return {};
        },
        {},
      ],
    });
    const first = await t.run(controller.signal);
    expect(first.status).toBe("in_progress");
    expect(t.state().next).toMatchObject({ stage: "research", attempt: 1, resume: { sessionId: "fake-session-1" } });
    expect(read(t.runDir, "PROGRESS.md")).toContain("research · paused");

    await t.run();
    expect(t.calls()).toEqual(["research#1", "research#1@resume", "plan#1"]);
    expect(t.fake.requests[1]!.resume!.message).toMatch(/interrupted/);
  });

  it("recovers a crashed stage by resuming its session", async () => {
    const t = setup();
    mkdirSync(t.runDir, { recursive: true });
    saveState(t.runDir, { ...freshState(), current: { stage: "research", attempt: 1, sessionId: "s-crashed" } });
    updateCard(t.cardPath, { status: "in_progress", stage: "research" });
    writeFileSync(join(t.runDir, ".lock"), "999999"); // left by the dead process

    expect((await t.run()).waitingFor).toBe("plan_approval");
    expect(t.fake.requests[0]!.resume).toMatchObject({ sessionId: "s-crashed" });
    expect(read(t.runDir, "PROGRESS.md")).toContain("The last run stopped during research; resuming its session.");
  });

  it("restarts a crashed stage fresh when no session was recorded", async () => {
    const t = setup();
    mkdirSync(t.runDir, { recursive: true });
    saveState(t.runDir, { ...freshState(), current: { stage: "plan", attempt: 1 } });
    updateCard(t.cardPath, { status: "in_progress", stage: "plan" });
    await t.run();
    expect(t.calls()).toEqual(["plan#1"]);
  });

  it("recovers a Milestone 1 card that has no state file", async () => {
    const t = setup();
    updateCard(t.cardPath, { status: "in_progress", stage: "implement" });
    await t.run();
    expect(t.calls()).toEqual(["implement#1", "verify#1"]);
  });
});
