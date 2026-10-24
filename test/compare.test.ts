import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCard, updateCard } from "../src/card.js";
import { listCompares, planCompare, readCompareFile, runCompare } from "../src/compare.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { defaultFakeOutput, FakeExecutor } from "../src/executors/fake.js";
import type { StageRequest } from "../src/executors/types.js";
import type { ExecutorName } from "../src/types.js";
import { PRD_CARD, tempBoard, writeCard } from "./helpers.js";

function setup() {
  const board = tempBoard();
  writeCard(board);
  const out = (md: string) => (req: StageRequest) => ({ output: { ...defaultFakeOutput(req), output_markdown: md } });
  const claude = new FakeExecutor({
    research: (req) => ({ ...out("# Claude\nSee https://qdrant.tech and https://milvus.io/docs.")(req), costUsd: 0.0321, turns: 6, tokens: { input: 12000, output: 900 } }),
  });
  const opencode = new FakeExecutor({
    research: (req) => ({ ...out("# OpenCode\nSee https://qdrant.tech, https://weaviate.io.")(req), turns: 9, tokens: { input: 30000, output: 1500 } }),
  });
  const getExecutor = (name: ExecutorName) => (name === "opencode" ? opencode : claude);
  const deps = { board, config: DEFAULT_CONFIG, getExecutor, now: () => new Date("2026-10-23T12:34:56Z") };
  return { board, claude, opencode, deps };
}

describe("compare", () => {
  it("runs Research on both executors with the same prompt, without moving the card", async () => {
    const t = setup();
    const plan = planCompare(t.deps, "7");
    expect(plan.model).toBe("opencode/glm-5.3-flash-free");
    expect(plan.dir).toBe(join(t.board.runDir("0007"), "compare", "20261023-123456"));
    const summary = await runCompare(t.deps, plan);

    const [c] = t.claude.requests;
    const [o] = t.opencode.requests;
    expect(c!.prompt).toBe(o!.prompt);
    expect(c!.systemPrompt).toBe(o!.systemPrompt);
    expect(c).toMatchObject({ model: "claude-sonnet-5-5", workDir: plan.dir, capabilities: ["read_files", "web_search", "web_fetch"] });
    expect(o!.model).toBe("opencode/glm-5.3-flash-free");

    expect(readFileSync(join(plan.dir, "research.claude.md"), "utf8")).toContain("# Claude");
    expect(readFileSync(join(plan.dir, "research.opencode.md"), "utf8")).toContain("# OpenCode");
    expect(summary).toContain("| Model | `claude-sonnet-5-5` | `opencode/glm-5.3-flash-free` |");
    expect(summary).toContain("| Turns | 6 | 9 |");
    expect(summary).toContain("| Tokens | 12,000 in / 900 out | 30,000 in / 1,500 out |");
    expect(summary).toContain("| Cost | $0.0321 | $0.00 (free model) |");
    expect(summary).toContain("| Sources cited | 2 | 2 |");
    expect(summary).toMatch(/## Sources only Claude cited\n\n- https:\/\/milvus\.io\/docs/);
    expect(summary).toMatch(/## Sources only OpenCode cited\n\n- https:\/\/weaviate\.io/);
    expect(existsSync(join(plan.dir, "logs", "claude.jsonl"))).toBe(true);
    expect(existsSync(join(plan.dir, "running"))).toBe(false);

    const fm = readCard(t.board.findCardPath("7")).fm;
    expect(fm).toMatchObject({ status: "ready", cost_usd: 0.0321, turns: 15 });
    expect(listCompares(t.board, "7")).toEqual([{ name: "20261023-123456", running: false, files: ["compare.md", "research.claude.md", "research.opencode.md"] }]);
    expect(readCompareFile(t.board, "7", "20261023-123456", "compare.md")).toBe(summary);
    expect(readCompareFile(t.board, "7", "20261023-123456", "../state.json")).toBeNull();
    expect(readCompareFile(t.board, "7", "..", "compare.md")).toBeNull();
  });

  it("records a failed side instead of failing the compare", async () => {
    const t = setup();
    const opencode = new FakeExecutor({ research: { outcome: "error", errors: ["APIError: Rate limit exceeded"] } });
    const deps = { ...t.deps, getExecutor: (n: ExecutorName) => (n === "opencode" ? opencode : t.claude) };
    const summary = await runCompare(deps, planCompare(deps, "7"));
    expect(summary).toContain("| Outcome | completed | error (APIError: Rate limit exceeded) |");
  });

  it("refuses cards other than research, models not on the list, and cards with no budget left", () => {
    const t = setup();
    expect(() => planCompare(t.deps, "7", { model: "opencode/paid" })).toThrow(/not on opencode.models/);
    updateCard(t.board.findCardPath("7"), { cost_usd: 5 });
    expect(() => planCompare(t.deps, "7")).toThrow(/no budget left/);
    writeCard(t.board, PRD_CARD.replace("id: 0007", "id: 0008").replace("type: research", "type: browse"), "0008-b.card.md");
    expect(() => planCompare(t.deps, "8")).toThrow(/compare runs Research of research cards only/);
  });
});
