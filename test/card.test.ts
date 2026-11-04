import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  effectiveBudget,
  newCardText,
  parseCard,
  readCard,
  renderScalar,
  setFrontmatterScalar,
  slugify,
  stageConfigFor,
  updateCard,
} from "../src/card.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { PRD_CARD, tempBoard, writeCard } from "./helpers.js";

const BODY = PRD_CARD.slice(PRD_CARD.indexOf("## Goal"));

describe("parseCard", () => {
  it("parses the PRD example card", () => {
    const card = parseCard(PRD_CARD, "/x/0007-compare-vector-dbs.card.md");
    expect(card.fm).toMatchObject({
      id: "0007",
      title: "Compare vector databases for Distill",
      type: "research",
      status: "ready",
      stage: null,
      gate_plan: true,
      repo: null,
      budget: { max_turns: 60, max_usd: 5 },
      cost_usd: 0,
      turns: 0,
      question: null,
      error: null,
    });
    expect(card.body).toBe(BODY);
  });

  it("rejects an unknown status with the field name", () => {
    const text = PRD_CARD.replace("status: ready", "status: started");
    expect(() => parseCard(text, "c.card.md")).toThrow(/status/);
  });

  it("rejects a file without frontmatter", () => {
    expect(() => parseCard("## Goal\nx\n", "c.card.md")).toThrow(/frontmatter/);
  });

  it("rejects an id that doesn't match the file name", () => {
    expect(() => parseCard(PRD_CARD, "/x/0008-other.card.md")).toThrow(/does not match/);
  });

  it("parses a card created by newCardText", () => {
    const text = newCardText({ id: "0012", title: 'Title with "quotes": and colons', type: "research", status: "backlog" });
    const card = parseCard(text, "/x/0012-t.card.md");
    expect(card.fm.title).toBe('Title with "quotes": and colons');
    expect(card.fm.status).toBe("backlog");
    expect(card.fm.budget).toBeNull();
  });

  it("keeps a long repo path apart from its comment", () => {
    const repo = "/Users/someone/Developer/a-rather-long-repository-name: with a colon";
    const text = newCardText({ id: "0013", title: "Fix it", type: "code", status: "ready", repo });
    expect(parseCard(text, "/x/0013-t.card.md").fm).toMatchObject({ type: "code", repo });
    expect(text).toMatch(/^type: code {14}# research/m);
  });
});

describe("updateCard", () => {
  it("changes only dispatcher fields and keeps comments and the body byte for byte", () => {
    const board = tempBoard();
    const path = writeCard(board);
    updateCard(path, { status: "in_progress", stage: "research", cost_usd: 0.42, turns: 7 });
    const text = readFileSync(path, "utf8");

    expect(text.endsWith(BODY)).toBe(true);
    expect(text).toMatch(/^id: "0007"$/m);
    expect(text).toMatch(/^status: in_progress\s+# backlog \| ready/m);
    expect(text).toMatch(/^stage: research\s+# research \| plan/m);
    expect(text).toContain("budget: { max_turns: 60, max_usd: 5 }");
    expect(text).toContain("cost_usd: 0.42");
    expect(text).toContain("turns: 7");

    const again = readCard(path);
    expect(again.fm).toMatchObject({ id: "0007", status: "in_progress", stage: "research", cost_usd: 0.42, turns: 7 });
  });

  it("keeps comment columns and every untouched line exactly as written", () => {
    const board = tempBoard();
    const path = writeCard(board);
    updateCard(path, { status: "in_progress", stage: "implement", question: "Which region?" });
    const before = PRD_CARD.split("\n");
    const after = readFileSync(path, "utf8").split("\n");
    expect(after[1]).toBe('id: "0007"');
    expect(after[4]).toBe("status: in_progress     # backlog | ready | in_progress | waiting | review | done | failed");
    expect(after[5]).toBe("stage: implement        # research | plan | implement | verify");
    expect(after[10]).toBe("question: Which region? # set by the agent when it needs you");
    for (const i of [2, 3, 6, 7, 8, 9]) expect(after[i]).toBe(before[i]);
  });

  it("writes the budget as a one-line map and waiting_for as a scalar", () => {
    const board = tempBoard();
    const path = writeCard(board);
    updateCard(path, { budget: { max_turns: 80, max_usd: 7.5 }, waiting_for: "budget" });
    const text = readFileSync(path, "utf8");
    expect(text).toContain("budget: { max_turns: 80, max_usd: 7.5 }\n");
    expect(text).toContain("waiting_for: budget");
    expect(readCard(path).fm).toMatchObject({ budget: { max_turns: 80, max_usd: 7.5 }, waiting_for: "budget" });
  });

  it("re-reads the file, so edits made meanwhile survive", () => {
    const board = tempBoard();
    const path = writeCard(board);
    readCard(path);
    // The person raises the budget and edits the body while a stage runs.
    const edited = readFileSync(path, "utf8")
      .replace("max_usd: 5", "max_usd: 9")
      .replace("Links, constraints, files.", "Must run offline.");
    writeFileSync(path, edited);
    updateCard(path, (fm) => ({ turns: fm.turns + 3 }));
    const card = readCard(path);
    expect(card.fm.budget?.max_usd).toBe(9);
    expect(card.fm.turns).toBe(3);
    expect(card.body).toContain("Must run offline.");
  });

  it("can set and clear question and error", () => {
    const board = tempBoard();
    const path = writeCard(board);
    updateCard(path, { status: "waiting", question: "Which region: us or eu?" });
    expect(readCard(path).fm.question).toBe("Which region: us or eu?");
    updateCard(path, { question: null, error: "boom" });
    expect(readCard(path).fm).toMatchObject({ question: null, error: "boom" });
  });
});

describe("setFrontmatterScalar", () => {
  it("replaces quoted values, including ones containing #", () => {
    expect(setFrontmatterScalar('question: "a # b"   # note\nerror: null', "question", null)).toBe(
      "question: null      # note\nerror: null",
    );
    expect(setFrontmatterScalar("question: 'it''s # x'", "question", "ok")).toBe("question: ok");
  });

  it("appends a missing key", () => {
    expect(setFrontmatterScalar("id: 1", "turns", 3)).toBe("id: 1\nturns: 3");
  });

  it("does not match a longer key with the same prefix", () => {
    expect(setFrontmatterScalar("stages: {}\nstage: null", "stage", "plan")).toBe("stages: {}\nstage: plan");
  });

  it("declines block values so the caller can fall back", () => {
    expect(setFrontmatterScalar("question: |\n  line one\n  line two", "question", null)).toBeNull();
    expect(setFrontmatterScalar("question:\n  - a", "question", null)).toBeNull();
  });

  it("falls back to a YAML rewrite for block values in a real card", () => {
    const board = tempBoard();
    const path = writeCard(board, PRD_CARD.replace("question: null          # set by the agent when it needs you", "question: |\n  multi\n  line"));
    updateCard(path, { question: null, status: "waiting" });
    expect(readCard(path).fm).toMatchObject({ question: null, status: "waiting" });
  });

  it.each([
    ["research", "research"],
    ["0007", '"0007"'],
    ["null", '"null"'],
    ["Budget reached: 10/60 turns", '"Budget reached: 10/60 turns"'],
    ["Is #1 better?", '"Is #1 better?"'],
    ["line\nbreak", '"line\\nbreak"'],
    ["", '""'],
  ])("renders %j as %s", (value, rendered) => {
    expect(renderScalar(value)).toBe(rendered);
  });
});

describe("budgets and stage overrides", () => {
  it("uses the card budget over config, field by field", () => {
    const fm = parseCard(PRD_CARD.replace("budget: { max_turns: 60, max_usd: 5 }", "budget: { max_usd: 2 }"), "c.card.md").fm;
    expect(effectiveBudget(DEFAULT_CONFIG, fm)).toEqual({ max_turns: 60, max_usd: 2 });
    const none = parseCard(PRD_CARD.replace("budget: { max_turns: 60, max_usd: 5 }", "budget: null"), "c.card.md").fm;
    expect(effectiveBudget({ ...DEFAULT_CONFIG, budget: { max_turns: 10, max_usd: 1 } }, none)).toEqual({ max_turns: 10, max_usd: 1 });
  });

  it("merges per-card stage overrides over config", () => {
    const text = PRD_CARD.replace("cost_usd: 0", "cost_usd: 0\nstages: { research: { model: claude-haiku-5-5 } }");
    const fm = parseCard(text, "c.card.md").fm;
    expect(stageConfigFor(DEFAULT_CONFIG, fm, "research")).toEqual({ executor: "claude", model: "claude-haiku-5-5" });
    expect(stageConfigFor(DEFAULT_CONFIG, fm, "plan")).toEqual(DEFAULT_CONFIG.stages.plan);
  });
});

describe("board", () => {
  it("allocates ids and finds cards by id", () => {
    const board = tempBoard();
    writeCard(board);
    const created = board.createCard("Compare static site generators!", "research", "backlog");
    expect(created.id).toBe("0008");
    expect(created.path).toBe(join(board.cardsDir, "0008-compare-static-site-generators.card.md"));
    expect(board.findCardPath("8")).toBe(created.path);
    expect(() => board.findCardPath("42")).toThrow(/No card 0042/);
  });

  it("lists files in cards/ it skips because of their name", () => {
    const board = tempBoard();
    writeCard(board);
    writeFileSync(join(board.cardsDir, "0004-key-commitment.md"), PRD_CARD.replace("id: 0007", 'id: "0004"'));
    writeFileSync(join(board.cardsDir, "0005-no-frontmatter.md"), "## Goal\nx\n");
    writeFileSync(join(board.cardsDir, "notes.txt"), "x");
    writeFileSync(join(board.cardsDir, ".DS_Store"), "x");
    writeFileSync(join(board.cardsDir, "0007-x.card.md.tmp-1-ab"), "x");
    mkdirSync(join(board.cardsDir, "archive"));
    expect(board.skippedCardFiles()).toEqual([
      { name: "0004-key-commitment.md", reason: expect.stringMatching(/NNNN-title\.card\.md.*Rename it to 0004-key-commitment\.card\.md\./) },
      { name: "0005-no-frontmatter.md", reason: expect.stringMatching(/Renaming it to 0005-no-frontmatter\.card\.md isn't enough: missing YAML frontmatter/) },
      { name: "notes.txt", reason: expect.not.stringMatching(/Renam/) },
    ]);
    expect(board.cardFiles().map((c) => c.id)).toEqual(["0007"]);
  });

  it("slugifies titles", () => {
    expect(slugify("Compare vector DBs — for Distill (v2)")).toBe("compare-vector-dbs-for-distill-v2");
    expect(slugify("¿Qué?")).toBe("que");
    expect(slugify("!!!")).toBe("card");
  });
});
