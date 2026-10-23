import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Board } from "../src/board.js";
import { readCard } from "../src/card.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { defaultFakeOutput, FakeExecutor, type FakeScript } from "../src/executors/fake.js";
import { runCard } from "../src/runner.js";
import { PRD_CARD, tempBoard, writeCard } from "./helpers.js";

/** The PRD card with the plan gate off, so these tests cover the loop without stopping at the gate. */
const NO_GATE = PRD_CARD.replace("gate_plan: true", "gate_plan: false");

function setup(script: FakeScript = {}, opts: { config?: Partial<Config>; card?: string } = {}) {
  const board = tempBoard();
  const cardPath = writeCard(board, opts.card ?? NO_GATE);
  const fake = new FakeExecutor(script);
  const config = { ...DEFAULT_CONFIG, ...opts.config };
  const run = () => runCard({ board, config, getExecutor: () => fake, now: () => new Date("2026-10-23T12:00:00Z") }, "7");
  return { board, cardPath, fake, run, runDir: board.runDir("0007") };
}

const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");

function verifyFail(findings = "Criterion 1 fails: only 3 options compared.") {
  return (req: Parameters<typeof defaultFakeOutput>[0]) => ({
    output: {
      ...defaultFakeOutput(req),
      summary: "Verify failed.",
      output_markdown: findings,
      verdict: "fail",
      criteria: [{ criterion: "At least 4 options", pass: false, evidence: "Only 3." }],
    },
  });
}

describe("runCard happy path", () => {
  it("runs four stages, writes outputs and PROGRESS.md, adds up spend, ends in review", async () => {
    const { fake, run, runDir, cardPath } = setup({
      research: { turns: 10, costUsd: 0.5 },
      plan: { turns: 3, costUsd: 0.25 },
      implement: { turns: 8, costUsd: 1 },
      verify: { turns: 4, costUsd: 0.125 },
    });
    const summary = await run();

    expect(summary).toMatchObject({ status: "review", turns: 25, costUsd: 1.875, question: null, error: null });
    expect(fake.requests.map((r) => r.stage)).toEqual(["research", "plan", "implement", "verify"]);
    for (const file of ["research.md", "plan.md", "result.md", "verify.md"]) {
      expect(existsSync(join(runDir, file))).toBe(true);
    }
    expect(read(runDir, "plan.md")).toContain("# Fake plan");
    for (const stage of ["research", "plan", "implement", "verify"]) {
      const lines = read(runDir, `logs/${stage}.jsonl`).trim().split("\n").map((l) => JSON.parse(l));
      expect(lines[0]).toMatchObject({ type: "tequio_attempt", stage, attempt: 1 });
      expect(lines.at(-1)).toMatchObject({ type: "tequio_result", outcome: "completed" });
    }

    const progress = read(runDir, "PROGRESS.md");
    expect(progress).toContain("## 2026-10-23T12:00:00Z · research · done · 10 turns · $0.50");
    expect(progress.match(/^## .* · done · /gm)).toHaveLength(4);
    expect(progress).toContain("Ready for your review.");

    const { fm } = readCard(cardPath);
    expect(fm).toMatchObject({ status: "review", stage: "verify", turns: 25, cost_usd: 1.875 });
    expect(existsSync(join(runDir, ".lock"))).toBe(false);
  });

  it("gives each stage the card, PROGRESS.md and the earlier outputs, with the right tools", async () => {
    const { fake, run, runDir } = setup();
    await run();
    const [research, plan, implement, verify] = fake.requests;

    expect(research!.prompt).toContain("Pick a vector DB for a ~2M chunk corpus");
    expect(research!.capabilities).toEqual(["read_files", "web_search", "web_fetch"]);
    expect(research!.writableDirs).toEqual([]);
    expect(research!.model).toBe("claude-sonnet-5-5");

    expect(plan!.prompt).toContain("research.md (from the research stage)");
    expect(plan!.prompt).toContain("Fake research stage (attempt 1)"); // from PROGRESS.md
    expect(plan!.capabilities).toEqual(["read_files"]);
    expect(plan!.model).toBe("claude-opus-5-5");

    expect(implement!.prompt).toContain("plan.md (from the plan stage)");
    expect(implement!.writableDirs).toEqual([join(runDir, "work")]);
    expect(implement!.capabilities).toContain("write_files");

    expect(verify!.prompt).toContain("result.md (from the implement stage)");
    expect(verify!.capabilities).toEqual(["read_files"]);
    expect(verify!.outputSchema).toMatchObject({ required: expect.arrayContaining(["verdict", "criteria"]) });
    for (const req of fake.requests) expect(req.workDir).toBe(runDir);
  });
});

describe("budget", () => {
  it("passes what is left of the card's budget to each stage", async () => {
    const card = NO_GATE.replace("cost_usd: 0", "cost_usd: 4.5\nturns: 50");
    const { fake, run } = setup({ research: { turns: 2, costUsd: 0.1 } }, { card });
    await run();
    expect(fake.requests[0]!.limits).toEqual({ maxTurns: 10, maxUsd: 0.5 });
    expect(fake.requests[1]!.limits).toEqual({ maxTurns: 8, maxUsd: 0.4 });
  });

  it("moves the card to waiting when a stage hits the cap, keeping partial output", async () => {
    const { fake, run, runDir, cardPath } = setup({
      research: { turns: 4, costUsd: 0.2 },
      plan: { outcome: "budget_exhausted", turns: 6, costUsd: 4.9, partialText: "Draft plan so far" },
    });
    const summary = await run();

    expect(summary.status).toBe("waiting");
    expect(summary.question).toBe("Budget reached during plan: 10/60 turns, $5.10/$5. Raise the card's budget to continue.");
    expect(fake.requests.map((r) => r.stage)).toEqual(["research", "plan"]);
    expect(read(runDir, "plan.partial.md")).toBe("Draft plan so far");
    expect(existsSync(join(runDir, "plan.md"))).toBe(false);
    expect(read(runDir, "PROGRESS.md")).toMatch(/plan · budget stop · 6 turns · \$4\.90/);
    expect(readCard(cardPath).fm).toMatchObject({ status: "waiting", stage: "plan", cost_usd: 5.1, turns: 10 });
  });

  it("treats a turn cap the same way", async () => {
    const { run } = setup({ research: { outcome: "turns_exhausted", turns: 60 } });
    const summary = await run();
    expect(summary.status).toBe("waiting");
    expect(summary.question).toMatch(/^Budget reached during research: 60\/60 turns/);
  });

  it("stops before a stage when the budget is already spent", async () => {
    const { fake, run } = setup({ research: { turns: 1, costUsd: 5 } });
    const summary = await run();
    expect(fake.requests).toHaveLength(1);
    expect(summary.status).toBe("waiting");
    expect(summary.question).toMatch(/^Budget reached before plan/);
  });

  it("picks up a budget raised while a stage is running", async () => {
    let path = "";
    const { fake, run, cardPath } = setup({
      research: () => {
        writeFileSync(path, readFileSync(path, "utf8").replace("max_usd: 5", "max_usd: 20"));
        return { turns: 1, costUsd: 6 };
      },
    });
    path = cardPath;
    const summary = await run();
    expect(summary.status).toBe("review");
    expect(fake.requests[1]!.limits.maxUsd).toBe(14);
  });
});

describe("stops and failures", () => {
  it("moves the card to waiting with the agent's question", async () => {
    const { run, runDir } = setup({
      research: (req) => ({
        output: { ...defaultFakeOutput(req), status: "needs_input", question: "Is a managed cloud option acceptable?" },
      }),
    });
    const summary = await run();
    expect(summary).toMatchObject({ status: "waiting", question: "Is a managed cloud option acceptable?" });
    expect(read(runDir, "PROGRESS.md")).toContain("Question: Is a managed cloud option acceptable?");
  });

  it("fails the card when the executor reports an error", async () => {
    const { run, cardPath } = setup({ plan: { outcome: "error", errors: ["overloaded"] } });
    const summary = await run();
    expect(summary).toMatchObject({ status: "failed", error: "plan failed: overloaded" });
    expect(readCard(cardPath).fm.stage).toBe("plan");
  });

  it("fails the card when the executor throws", async () => {
    const { run } = setup({ research: { throws: new Error("spawn ENOENT") } });
    expect(await run()).toMatchObject({ status: "failed", error: "research failed: spawn ENOENT" });
  });

  it("fails the card when the answer doesn't match the stage schema", async () => {
    const { run } = setup({ research: { output: { status: "done", summary: "no document" } } });
    const summary = await run();
    expect(summary.status).toBe("failed");
    expect(summary.error).toMatch(/output_markdown/);
  });

  it("only runs ready research and code cards", async () => {
    const backlog = setup({}, { card: NO_GATE.replace("status: ready", "status: backlog") });
    await expect(backlog.run()).rejects.toThrow(/is backlog; only ready or in-progress cards can run/);
    const browse = setup({}, { card: NO_GATE.replace("type: research", "type: browse") });
    await expect(browse.run()).rejects.toThrow(/browser cards arrive in Milestone 5/);
    expect(backlog.fake.requests).toHaveLength(0);
    expect(browse.fake.requests).toHaveLength(0);
  });

  it("refuses to run a card that is already running", async () => {
    const { run, runDir, board } = setup();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, ".lock"), String(process.ppid));
    await expect(run()).rejects.toThrow(/already running/);
    expect(readCard(join(board.cardsDir, "0007-compare-vector-dbs.card.md")).fm.status).toBe("ready");
  });

  it("replaces a stale lock from a process that is gone", async () => {
    const { run, runDir } = setup();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, ".lock"), "999999");
    expect((await run()).status).toBe("review");
  });
});

describe("verify loop", () => {
  it("sends findings back to implement and passes on the retry", async () => {
    const { fake, run, runDir } = setup({ "verify#1": verifyFail() });
    const summary = await run();

    expect(summary.status).toBe("review");
    expect(fake.requests.map((r) => `${r.stage}#${r.attempt}`)).toEqual([
      "research#1", "plan#1", "implement#1", "verify#1", "implement#2", "verify#2",
    ]);
    expect(fake.requests[4]!.prompt).toContain("Criterion 1 fails: only 3 options compared.");
    expect(read(runDir, "verify.attempt-1.md")).toContain("Criterion 1 fails");
    expect(read(runDir, "result.attempt-1.md")).toContain("# Fake implement");
    expect(read(runDir, "PROGRESS.md")).toContain("verify · verify failed");
  });

  it("moves to waiting after the configured number of retries", async () => {
    const { fake, run } = setup({ verify: verifyFail() });
    const summary = await run();
    expect(summary).toMatchObject({ status: "waiting", question: "Verify still fails after 2 retries. See verify.md." });
    expect(fake.requests.filter((r) => r.stage === "implement")).toHaveLength(3);
  });

  it("honors verify.max_retries from config", async () => {
    const { fake, run } = setup({ verify: verifyFail() }, { config: { verify: { max_retries: 0 } } });
    const summary = await run();
    expect(summary.question).toBe("Verify still fails after 0 retries. See verify.md.");
    expect(fake.requests.filter((r) => r.stage === "verify")).toHaveLength(1);
  });
});

describe("executor selection", () => {
  it("asks for the executor configured per stage", async () => {
    const board: Board = tempBoard();
    writeCard(board, NO_GATE.replace("cost_usd: 0", "cost_usd: 0\nstages: { research: { executor: fake } }"));
    const asked: string[] = [];
    const fake = new FakeExecutor();
    await runCard({ board, config: DEFAULT_CONFIG, getExecutor: (name) => (asked.push(name), fake) }, "7");
    expect(asked).toEqual(["fake", "claude", "claude", "claude"]);
  });
});
