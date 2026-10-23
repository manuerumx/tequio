import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cancel, move, reset, retry, setGatePlan } from "../src/actions.js";
import { bodyHash, readCard, writeCardBody } from "../src/card.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { FakeExecutor, type FakeScript } from "../src/executors/fake.js";
import { cancelRequestPath, runCard } from "../src/runner.js";
import { describeLogRecord } from "../src/shared/describe.js";
import { loadState } from "../src/state.js";
import { PRD_CARD, tempBoard, writeCard } from "./helpers.js";

function setup(script: FakeScript = {}, card = PRD_CARD) {
  const board = tempBoard();
  const cardPath = writeCard(board, card);
  const fake = new FakeExecutor(script);
  const ctx = { board, config: DEFAULT_CONFIG };
  const run = (signal?: AbortSignal) => runCard({ ...ctx, getExecutor: () => fake, cancelPollMs: 10 }, "7", { signal });
  return { board, cardPath, fake, ctx, run, runDir: board.runDir("0007"), fm: () => readCard(cardPath).fm };
}

/** A research step that runs until its stage is aborted. */
const untilAborted: FakeScript = {
  research: [(req) => new Promise((resolve) => req.signal.addEventListener("abort", () => resolve({ costUsd: 0.1 }))), {}],
};

describe("cancel", () => {
  it("stops a running stage through the request file; the card fails and retry resumes", async () => {
    const t = setup(untilAborted);
    const running = t.run();
    await vi.waitFor(() => expect(t.fake.requests).toHaveLength(1));
    expect(cancel(t.ctx, "7")).toMatch(/Cancelling card 0007/);
    expect(existsSync(cancelRequestPath(t.runDir))).toBe(true);

    const summary = await running;
    expect(summary).toMatchObject({ status: "failed", error: "Cancelled by you.", costUsd: 0.1 });
    expect(existsSync(cancelRequestPath(t.runDir))).toBe(false);
    expect(loadState(t.runDir)!.pending).toMatchObject({ kind: "failed", step: { stage: "research", resume: { sessionId: "fake-session-1" } } });
    expect(readFileSync(join(t.runDir, "PROGRESS.md"), "utf8")).toContain("research · cancelled");

    retry(t.ctx, "7");
    await t.run();
    expect(t.fake.requests[1]!.resume).toMatchObject({ sessionId: "fake-session-1" });
  });

  it("cancels a queued card directly", async () => {
    const t = setup({ plan: { outcome: "budget_exhausted", costUsd: 5 } });
    await t.run();
    writeFileSync(t.cardPath, readFileSync(t.cardPath, "utf8").replace("max_usd: 5", "max_usd: 9"));
    const { resumeIfBudgetRaised } = await import("../src/actions.js");
    expect(resumeIfBudgetRaised(t.ctx, "7")).toBe(true);
    expect(cancel(t.ctx, "7")).toBe("Card 0007 cancelled.");
    expect(t.fm()).toMatchObject({ status: "failed", error: "Cancelled by you." });
    expect(loadState(t.runDir)!).toMatchObject({ next: null, pending: { kind: "failed", step: { stage: "plan" } } });
  });

  it("still pauses (not cancels) on the run's own abort signal", async () => {
    const t = setup(untilAborted);
    const controller = new AbortController();
    const running = t.run(controller.signal);
    await vi.waitFor(() => expect(t.fake.requests).toHaveLength(1));
    controller.abort();
    expect((await running).status).toBe("in_progress");
  });

  it("refuses to cancel a card that is not in progress", async () => {
    const t = setup();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(t.runDir, { recursive: true });
    await t.run(); // stops at the plan gate
    writeFileSync(cancelRequestPath(t.runDir), "late");
    expect(() => cancel(t.ctx, "7")).toThrow(/waiting for plan approval\); there is nothing to cancel/);
  });
});

describe("board actions", () => {
  it("moves cards only between Backlog and Ready", () => {
    const t = setup({}, PRD_CARD.replace("status: ready", "status: backlog"));
    expect(move(t.ctx, "7", "ready")).toBe("Card 0007 is ready.");
    expect(move(t.ctx, "7", "backlog")).toBe("Card 0007 is back in the backlog.");
    expect(() => move(t.ctx, "7", "backlog")).toThrow(/only ready cards move to Backlog/);
  });

  it("sets the plan gate override", () => {
    const t = setup();
    expect(setGatePlan(t.ctx, "7", false)).toBe("Card 0007 plan gate: off.");
    expect(t.fm().gate_plan).toBe(false);
    expect(setGatePlan(t.ctx, "7", null)).toBe("Card 0007 plan gate: default (on).");
    expect(readFileSync(t.cardPath, "utf8")).toMatch(/^gate_plan: null\s+# overrides config default$/m);
  });

  it("resets a card and archives its run", async () => {
    const t = setup();
    await t.run();
    const res = reset(t.ctx, "7");
    expect(res.message).toBe("Card 0007 is ready again. Previous spend: 2 turns, $0.00.");
    expect(existsSync(res.archived!)).toBe(true);
    expect(t.fm()).toMatchObject({ status: "ready", turns: 0, waiting_for: null });
  });
});

describe("writeCardBody", () => {
  it("replaces the body only, and refuses if it changed meanwhile", () => {
    const t = setup();
    const before = readCard(t.cardPath);
    const res = writeCardBody(t.cardPath, "## Goal\nNew goal.", bodyHash(before.body));
    expect(res.ok).toBe(true);
    const text = readFileSync(t.cardPath, "utf8");
    expect(text.startsWith(`---\n${before.frontmatter}\n---\n## Goal\nNew goal.\n`)).toBe(true);
    expect(writeCardBody(t.cardPath, "stale edit", bodyHash(before.body)).ok).toBe(false);
    expect(readCard(t.cardPath).body).toBe("## Goal\nNew goal.\n");
  });
});

describe("describeLogRecord", () => {
  it("renders stage markers, tool calls, prose and results", () => {
    expect(describeLogRecord({ ts: "t", type: "tequio_attempt", stage: "plan", attempt: 2, model: "m", resume: { sessionId: "s" } })).toEqual([
      { ts: "t", kind: "stage", text: "plan (attempt 2) · resuming session · m" },
    ]);
    const msg = { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Looking up pgvector." }, { type: "tool_use", name: "WebSearch", input: { query: "pgvector benchmarks" } }] } };
    expect(describeLogRecord({ ts: "t", attempt: 1, msg })).toEqual([
      { ts: "t", kind: "text", text: "Looking up pgvector." },
      { ts: "t", kind: "tool", text: "WebSearch pgvector benchmarks" },
    ]);
    expect(describeLogRecord({ ts: "t", type: "tequio_result", outcome: "error", turns: 1, costUsd: 0.5, errors: ["overloaded"] })).toEqual([
      { ts: "t", kind: "error", text: "error · 1 turn · $0.50 · overloaded" },
    ]);
    expect(describeLogRecord({ ts: "t", attempt: 1, msg: { type: "system", subtype: "init" } })).toEqual([]);
  });
});
