import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCard, updateCard } from "../src/card.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { addDrafts, checkDrafts, draftsDir, draftsSummary, planDrafts } from "../src/drafts.js";
import { FakeExecutor } from "../src/executors/fake.js";
import { runCard } from "../src/runner.js";
import { loadState } from "../src/state.js";
import { userPromptFor } from "../src/stages/prompts.js";
import { PRD_CARD, tempBoard, tempDir, writeCard } from "./helpers.js";

const GLM = "opencode/glm-5.3-flash-free";

function draft(id: string, over: { type?: string; repo?: string; stages?: string; extra?: string; body?: string } = {}): string {
  return [
    "---",
    `id: "${id}"`,
    `title: "Draft ${id}"`,
    `type: ${over.type ?? "research"}`,
    "status: backlog",
    ...(over.repo ? [`repo: ${over.repo}`] : []),
    ...(over.stages ? [`stages: ${over.stages}`] : []),
    ...(over.extra ? [over.extra] : []),
    "---",
    over.body ?? `## Goal\nDo ${id}.\n\n## Acceptance criteria\n- [ ] Done.\n`,
  ].join("\n");
}

function setup() {
  const board = tempBoard();
  const repo = tempDir("tequio-repo-");
  const config: Config = { ...DEFAULT_CONFIG, repos: { allow: [{ path: repo }] } };
  writeCard(board, PRD_CARD.replace("gate_plan: true ", "gate_plan: false"));
  const runDir = board.runDir("0007");
  const writeDraft = (name: string, text: string) => {
    mkdirSync(draftsDir(runDir), { recursive: true });
    writeFileSync(join(draftsDir(runDir), name), text);
  };
  const ctx = { board, config, now: () => new Date("2026-11-04T12:00:00Z") };
  return { board, repo, config, runDir, writeDraft, ctx };
}

/** Run the card to Review with the fake executor; Implement writes `drafts` into work/cards/. */
async function runToReview(t: ReturnType<typeof setup>, drafts: Record<string, string>) {
  const fake = new FakeExecutor({
    implement: (req) => {
      const dir = join(req.writableDirs![0]!, "cards");
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(drafts)) writeFileSync(join(dir, name), text);
      return {};
    },
  });
  await runCard({ board: t.board, config: t.config, getExecutor: () => fake }, "7");
  return fake;
}

describe("card format in research prompts", () => {
  it("tells every stage of a research card how to write drafts, and Verify what Tequio found", async () => {
    const t = setup();
    const fake = await runToReview(t, {
      "0008-a.card.md": draft("0008", { type: "code", repo: t.repo, stages: `{ implement: { executor: opencode, model: ${GLM} } }` }),
      "0009-b.md": draft("0009"),
    });
    expect(readCard(t.board.findCardPath("7")).fm.status).toBe("review");
    const prompt = (stage: string) => fake.requests.find((r) => r.stage === stage)!.prompt;
    for (const stage of ["research", "plan", "implement"]) {
      const p = prompt(stage);
      expect(p).toContain("## Creating Tequio cards");
      expect(p).toContain("work/cards/NNNN-short-title.card.md. Number the cards from 0008 up");
      expect(p).toContain(`repo: code and mixed cards only, one of: ${t.repo}.`);
      expect(p).toContain(`Research and Implement of research and code cards may instead run on OpenCode with one of these models: ${DEFAULT_CONFIG.opencode.models.join(", ")}`);
      expect(p).not.toContain("## Card drafts (checked by Tequio)");
    }
    const verify = prompt("verify");
    expect(verify).not.toContain("## Creating Tequio cards");
    expect(verify).toContain("## Card drafts (checked by Tequio)");
    expect(verify).toContain(`- 0008-a.card.md: valid (code, repo ${t.repo}; Research claude, Implement ${GLM})`);
    expect(verify).toContain("- 0009-b.md: invalid. Card files are named NNNN-title.card.md.");
  });

  it("leaves the section out when no card drafts are asked for in the prompt inputs", () => {
    const fm = readCard(writeCard(tempBoard())).fm;
    const p = userPromptFor("research", { fm, body: "## Goal\nx", progress: "", priorOutputs: [], notes: [], attempt: 1 });
    expect(p).not.toContain("Creating Tequio cards");
  });

  it("says when no repos or OpenCode models are allowed", async () => {
    const t = setup();
    t.config = { ...t.config, repos: { allow: [] }, opencode: { models: [] } };
    const fake = await runToReview(t, {});
    const p = fake.requests.find((r) => r.stage === "implement")!.prompt;
    expect(p).toContain("no repos are allowed on this board, so don't create code or mixed cards");
    expect(p).toContain("Leave out stages: the board's defaults apply.");
    expect(fake.requests.find((r) => r.stage === "verify")!.prompt).toContain("(work/cards/ has no drafts.)");
  });
});

describe("checking drafts", () => {
  it("accepts good drafts and says what is wrong with the rest", () => {
    const t = setup();
    t.writeDraft("0008-ok.card.md", draft("0008", { type: "code", repo: t.repo, stages: `{ research: { executor: opencode, model: ${GLM} } }` }));
    t.writeDraft("notes.md", "x");
    t.writeDraft("0009-nofm.card.md", "## Goal\nx\n");
    t.writeDraft("0010-mismatch.card.md", draft("0011"));
    t.writeDraft("0012-norepo.card.md", draft("0012", { type: "code" }));
    t.writeDraft("0013-badrepo.card.md", draft("0013", { type: "code", repo: "/nowhere" }));
    t.writeDraft("0014-repo.card.md", draft("0014", { repo: t.repo }));
    t.writeDraft("0015-model.card.md", draft("0015", { stages: "{ research: { executor: opencode, model: opencode/nope } }" }));
    t.writeDraft("0016-browse.card.md", draft("0016", { type: "browse", stages: `{ research: { executor: opencode, model: ${GLM} } }` }));
    t.writeDraft("0017-plan.card.md", draft("0017", { stages: `{ plan: { executor: opencode, model: ${GLM} } }` }));
    t.writeDraft("0018-fake.card.md", draft("0018", { stages: "{ research: { executor: fake } }" }));
    t.writeDraft("0019-twin.card.md", draft("0008").replace('id: "0008"', 'id: "0019"'));
    t.writeDraft("0019-twin2.card.md", draft("0019"));
    t.writeDraft(".DS_Store", "x");
    const checks = Object.fromEntries(checkDrafts(t.board, t.config, t.runDir).map((c) => [c.file, c.ok ? "ok" : c.reason]));
    expect(checks).toEqual({
      "0008-ok.card.md": "ok",
      "0009-nofm.card.md": expect.stringContaining("missing YAML frontmatter"),
      "0010-mismatch.card.md": expect.stringContaining("does not match"),
      "0012-norepo.card.md": "A code card needs a repo from repos.allow.",
      "0013-badrepo.card.md": "repo /nowhere isn't on repos.allow.",
      "0014-repo.card.md": "Only code and mixed cards have a repo.",
      "0015-model.card.md": expect.stringContaining("stages.research: opencode/nope is not on opencode.models"),
      "0016-browse.card.md": expect.stringContaining("a browse card can't run it on OpenCode"),
      "0017-plan.card.md": "stages.plan: only Research and Implement can run on OpenCode.",
      "0018-fake.card.md": "stages.research: executor fake isn't allowed; use claude or opencode.",
      "0019-twin.card.md": "ok",
      "0019-twin2.card.md": "Card id 0019 is also used by 0019-twin.card.md.",
      "notes.md": "Card files are named NNNN-title.card.md.",
    });
  });
});

describe("adding drafts", () => {
  it("keeps the drafts' ids when they are free", async () => {
    const t = setup();
    await runToReview(t, { "0008-a.card.md": draft("0008"), "0009-b.card.md": draft("0009") });
    const plan = planDrafts(t.ctx, "7");
    expect(plan.renumbered).toBe(false);
    expect(plan.add.map((d) => [d.id, d.from])).toEqual([["0008", null], ["0009", null]]);
  });

  it("renumbers every draft when an id is taken, and rewrites references between them", async () => {
    const t = setup();
    writeCard(t.board, PRD_CARD.replace("id: 0007", 'id: "0008"'), "0008-taken.card.md");
    const body = "## Goal\nRuns after 0009 and before 0008. Not #0009, not suite 0x0009, not 2026-11-04, not v0009.1.\n";
    await runToReview(t, { "0008-a.card.md": draft("0008"), "0009-b.card.md": draft("0009", { body }) });
    const plan = planDrafts(t.ctx, "7");
    expect(plan.renumbered).toBe(true);
    expect(plan.add.map((d) => [d.id, d.from])).toEqual([["0009", "0008"], ["0010", "0009"]]);
    expect(plan.add[1]!.text).toContain("Runs after 0010 and before 0009. Not #0009, not suite 0x0009, not 2026-11-04, not v0009.1.");
    expect(plan.add[1]!.text).toContain('id: "0010"');
  });

  it("adds valid drafts to the Backlog once, with Tequio's fields reset and the executors kept", async () => {
    const t = setup();
    const stages = `{ research: { executor: opencode, model: ${GLM} }, implement: { executor: opencode, model: ${GLM} } }`;
    await runToReview(t, {
      "0008-a.card.md": draft("0008", { type: "code", repo: t.repo, stages, extra: "cost_usd: 3\nturns: 9\nquestion: Why?\nbudget: { max_usd: 2 }\ngate_plan: false" }).replace("status: backlog", "status: done"),
      "0009-bad.card.md": draft("0009", { stages: "{ research: { executor: opencode, model: opencode/nope } }" }),
    });
    expect(draftsSummary(t.ctx, readCard(t.board.findCardPath("7")), loadState(t.runDir))).toEqual({ pending: 1, invalid: 1, added: [], canAdd: true });

    expect(addDrafts(t.ctx, "7")).toBe("Added 1 card to Backlog: 0008. 1 draft was left out.");
    const added = readCard(t.board.findCardPath("8"));
    expect(added.path).toBe(join(t.board.cardsDir, "0008-draft-0008.card.md"));
    expect(added.fm).toMatchObject({ id: "0008", title: "Draft 0008", type: "code", status: "backlog", stage: null, repo: t.repo, cost_usd: 0, turns: 0, question: null, gate_plan: false, budget: { max_usd: 2 } });
    expect(added.fm.stages).toEqual({ research: { executor: "opencode", model: GLM }, implement: { executor: "opencode", model: GLM } });
    expect(added.body).toContain("Do 0008.");
    expect(loadState(t.runDir)?.drafts).toEqual({ added: [{ file: "0008-a.card.md", id: "0008" }] });
    expect(readFileSync(join(t.runDir, "PROGRESS.md"), "utf8")).toContain("Added 1 card draft to Backlog: 0008.");
    expect(existsSync(join(draftsDir(t.runDir), "0008-a.card.md"))).toBe(true); // the run keeps its record

    // Nothing new: not added twice.
    expect(() => addDrafts(t.ctx, "7")).toThrow(/no card drafts to add.*0009-bad\.card\.md: stages\.research/);
    expect(draftsSummary(t.ctx, readCard(t.board.findCardPath("7")), loadState(t.runDir))).toEqual({ pending: 0, invalid: 1, added: ["0008"], canAdd: false });

    // A draft fixed later is added on its own, at the next free id.
    t.writeDraft("0009-bad.card.md", draft("0009"));
    expect(addDrafts(t.ctx, "7")).toBe("Added 1 card to Backlog: 0009.");
    expect(() => addDrafts(t.ctx, "7")).toThrow("Card 0007's drafts are already on the board (0008, 0009).");
  });

  it("adds drafts only at Review or Done", async () => {
    const t = setup();
    await runToReview(t, { "0008-a.card.md": draft("0008") });
    updateCard(t.board.findCardPath("7"), { status: "in_progress" });
    expect(() => planDrafts(t.ctx, "7")).toThrow("Card 0007 is in_progress; its card drafts can be added at Review or once it is done.");
    expect(() => addDrafts(t.ctx, "7")).toThrow(/in_progress/);
    expect(draftsSummary(t.ctx, readCard(t.board.findCardPath("7")), loadState(t.runDir))).toMatchObject({ pending: 1, canAdd: false });
    updateCard(t.board.findCardPath("7"), { status: "done" });
    expect(addDrafts(t.ctx, "7")).toBe("Added 1 card to Backlog: 0008.");
  });

  it("refuses a card that never ran", () => {
    const t = setup();
    updateCard(t.board.findCardPath("7"), { status: "done" });
    expect(() => addDrafts(t.ctx, "7")).toThrow("Card 0007 hasn't run, so it has no card drafts.");
    expect(draftsSummary(t.ctx, readCard(t.board.findCardPath("7")), null)).toBeNull();
  });
});
