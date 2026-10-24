import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { approve } from "../src/actions.js";
import { readCard } from "../src/card.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { defaultFakeOutput, FakeExecutor, type FakeScript } from "../src/executors/fake.js";
import type { StageRequest } from "../src/executors/types.js";
import { runCard } from "../src/runner.js";
import { cardView } from "../src/server/views.js";
import { VerifyEnvelopeSchema, type VerifyEnvelope } from "../src/stages/envelope.js";
import { systemPromptFor } from "../src/stages/prompts.js";
import { judgeVerify } from "../src/stages/verify.js";
import { loadState } from "../src/state.js";
import { PRD_CARD, tempBoard, writeCard } from "./helpers.js";

const NO_GATE = PRD_CARD.replace("gate_plan: true", "gate_plan: false");
const EMAIL = { criterion: "The summary is emailed to the team", pass: false, evidence: "Tequio can't send email.", needs_person: { action: "send" as const, todo: "Email result.md to the team." } };
const OPTIONS = { criterion: "At least 4 options", pass: true, evidence: "Five compared." };
const MISSING = { criterion: "A recommendation with the reasoning", pass: false, evidence: "No recommendation." };

function envelope(criteria: VerifyEnvelope["criteria"], extra: Partial<VerifyEnvelope> = {}): VerifyEnvelope {
  return { status: "done", summary: "Verified.", output_markdown: "# Verify", verdict: "fail", criteria, ...extra };
}

const verifyWith = (criteria: VerifyEnvelope["criteria"], extra: Partial<VerifyEnvelope> = {}) => (req: StageRequest) => ({
  output: { ...defaultFakeOutput(req), ...envelope(criteria, extra) },
});

function setup(script: FakeScript, opts: { config?: Partial<Config> } = {}) {
  const board = tempBoard();
  writeCard(board, NO_GATE);
  const fake = new FakeExecutor(script);
  const config = { ...DEFAULT_CONFIG, ...opts.config };
  const run = () => runCard({ board, config, getExecutor: () => fake, now: () => new Date("2026-10-23T12:00:00Z") }, "7");
  return { board, config, fake, run, runDir: board.runDir("0007") };
}

describe("judgeVerify", () => {
  it("passes when the only failures are left for the person", () => {
    const j = judgeVerify(envelope([OPTIONS, EMAIL]), "research");
    expect(j).toEqual({ pass: true, left: [{ criterion: EMAIL.criterion, action: "send", todo: EMAIL.needs_person.todo }], rejected: [] });
  });

  it("fails when another criterion fails too, and still lists what is left for the person", () => {
    const j = judgeVerify(envelope([EMAIL, MISSING]), "research");
    expect(j.pass).toBe(false);
    expect(j.left).toHaveLength(1);
  });

  it("keeps a failing test run a failure on code cards", () => {
    const push = { ...EMAIL, criterion: "The branch is pushed", needs_person: { action: "push" as const, todo: "git push origin tequio/0007-x" } };
    expect(judgeVerify(envelope([push], { tests: [{ command: "npm test", exit_code: 0, summary: "ok" }] }), "code").pass).toBe(true);
    expect(judgeVerify(envelope([push], { tests: [{ command: "npm test", exit_code: 1, summary: "1 failed" }] }), "code").pass).toBe(false);
    expect(judgeVerify(envelope([push], { tests: [{ command: "npm test", exit_code: null, summary: "couldn't run" }] }), "code").pass).toBe(false);
  });

  it("accepts only the actions a card type can't do with the person's approval", () => {
    const submit = { ...EMAIL, needs_person: { action: "submit" as const, todo: "Submit the form." } };
    const browse = judgeVerify(envelope([submit]), "browse");
    expect(browse.pass).toBe(false);
    expect(browse.left).toEqual([]);
    expect(browse.rejected[0]).toMatch(/a browse card can do that with your approval/);

    const push = { ...EMAIL, needs_person: { action: "push" as const, todo: "git push" } };
    expect(judgeVerify(envelope([push]), "mixed").pass).toBe(true);
    expect(judgeVerify(envelope([EMAIL]), "mixed").pass).toBe(false);
  });

  it("does not let Verify's own pass rely on a rejected flag", () => {
    const submit = { ...EMAIL, needs_person: { action: "submit" as const, todo: "Submit the form." } };
    expect(judgeVerify(envelope([OPTIONS, submit], { verdict: "pass" }), "browse").pass).toBe(false);
    expect(judgeVerify(envelope([OPTIONS], { verdict: "pass" }), "browse").pass).toBe(true);
  });

  it("does not turn a fail with no flagged criteria into a pass", () => {
    expect(judgeVerify(envelope([OPTIONS]), "research").pass).toBe(false);
  });

  it("is part of the Verify schema and optional", () => {
    expect(VerifyEnvelopeSchema.safeParse(envelope([OPTIONS, EMAIL])).success).toBe(true);
    expect(VerifyEnvelopeSchema.safeParse(envelope([{ ...EMAIL, needs_person: { action: "deploy", todo: "x" } } as never])).success).toBe(false);
  });
});

describe("criteria left for the person", () => {
  it("goes straight to Review without Implement retries and lists what is left", async () => {
    const { board, config, fake, run, runDir } = setup({ verify: verifyWith([OPTIONS, EMAIL]) });
    const summary = await run();

    expect(summary.status).toBe("review");
    expect(fake.requests.map((r) => r.stage)).toEqual(["research", "plan", "implement", "verify"]);
    expect(loadState(runDir)?.pending).toEqual({ kind: "review", attempt: 1, leftForPerson: [{ criterion: EMAIL.criterion, action: "send", todo: EMAIL.needs_person.todo }] });
    const progress = readFileSync(join(runDir, "PROGRESS.md"), "utf8");
    expect(progress).toContain("All other criteria passed. Ready for your review. Left for you:");
    expect(progress).toContain("- The summary is emailed to the team: Email result.md to the team.");
    expect(cardView(board, config, readCard(board.findCardPath("7"))).leftForYou).toEqual([{ criterion: EMAIL.criterion, action: "send", todo: EMAIL.needs_person.todo }]);
  });

  it("retries only for the other failures, telling Implement to leave the rest alone", async () => {
    const { fake, run } = setup({ "verify#1": verifyWith([EMAIL, MISSING]), "verify#2": verifyWith([OPTIONS, EMAIL]) });
    const summary = await run();

    expect(summary.status).toBe("review");
    expect(fake.requests.map((r) => `${r.stage}#${r.attempt}`)).toEqual(["research#1", "plan#1", "implement#1", "verify#1", "implement#2", "verify#2"]);
    const retry = fake.requests[4]!.prompt;
    expect(retry).toContain("left for the person. Don't attempt them or work around them");
    expect(retry).toContain("- The summary is emailed to the team: Email result.md to the team.");
  });

  it("keeps the list when you accept a failed Verify as is", async () => {
    const { board, config, run, runDir } = setup({ verify: verifyWith([EMAIL, MISSING]) }, { config: { verify: { max_retries: 0 } } });
    expect((await run()).waitingFor).toBe("verify");
    expect(cardView(board, config, readCard(board.findCardPath("7"))).leftForYou).toHaveLength(1);

    approve({ board, config }, "7");
    expect(loadState(runDir)?.pending).toMatchObject({ kind: "review", leftForPerson: [{ action: "send" }] });
  });

  it("is a plain Review with no list when everything passes", async () => {
    const { board, config, run, runDir } = setup({});
    await run();
    expect(loadState(runDir)?.pending).toEqual({ kind: "review", attempt: 1 });
    expect(cardView(board, config, readCard(board.findCardPath("7"))).leftForYou).toEqual([]);
  });
});

describe("prompts", () => {
  it("tell every stage to leave forbidden criteria alone, and Verify how to flag them", () => {
    for (const type of ["research", "code", "browse", "mixed"] as const) {
      expect(systemPromptFor("implement", type)).toContain("don't attempt it or work around it. It is left for the person");
      expect(systemPromptFor("verify", type)).toContain("needs_person");
    }
    expect(systemPromptFor("plan", "code")).toContain('"Left for the person" section');
    expect(systemPromptFor("verify", "code")).toContain("git push origin <branch>");
    expect(systemPromptFor("verify", "browse")).toContain("use needs_person only for a git push or publishing a package");
  });
});
