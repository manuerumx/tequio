import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readCard } from "../src/card.js";
import { tempDir } from "./helpers.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

function tequio(board: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, TEQUIO_BOARD: board };
  delete env.TEQUIO_ANTHROPIC_API_KEY;
  const res = spawnSync(TSX, [join(ROOT, "src", "cli.ts"), ...args], { env, encoding: "utf8" });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

describe("tequio CLI (fake executor)", () => {
  it("creates, queues, runs, shows and resets a card", () => {
    const board = join(tempDir(), ".board");
    expect(tequio(board, "init").code).toBe(0);
    expect(tequio(board, "new", "Compare", "static", "site", "generators").out).toContain("Created 0001");
    expect(tequio(board, "run", "1", "--executor", "fake")).toMatchObject({ code: 1, err: expect.stringMatching(/is backlog/) });
    expect(tequio(board, "ready", "1").code).toBe(0);

    // The plan gate is on by default: the run stops after Plan.
    const run = tequio(board, "run", "1", "--executor", "fake");
    expect(run.code).toBe(0);
    expect(run.out).toContain("▸ research · claude-sonnet-5-5");
    expect(run.out).toContain("Card 0001: waiting (plan approval) · 2 turns");
    expect(run.out).toContain('Next: tequio approve 0001, or tequio revise 0001 "<changes>"');
    expect(tequio(board, "show", "1").out).toContain("status:  waiting (stage plan, waiting for plan approval)");
    expect(tequio(board, "answer", "1", "yes")).toMatchObject({ code: 1, err: expect.stringMatching(/nothing to answer/) });

    expect(tequio(board, "approve", "1").out).toContain("Plan approved. Card 0001 is queued");
    const cont = tequio(board, "run", "1", "--executor", "fake");
    expect(cont.out).toContain("Continuing 0001");
    expect(cont.out).toContain("Card 0001: review · 4 turns · $0.00 (estimate)");

    const cardPath = join(board, "cards", "0001-compare-static-site-generators.card.md");
    expect(readCard(cardPath).fm.status).toBe("review");
    expect(tequio(board, "approve", "1").out).toMatch(/Card 0001 is done\. Publish skipped: no notes\.vault set/);
    expect(readCard(cardPath).fm.status).toBe("done");

    const reset = tequio(board, "reset", "1");
    expect(reset.out).toContain("Card 0001 is ready again. Previous spend: 4 turns, $0.00.");
    expect(readCard(cardPath).fm).toMatchObject({ status: "ready", turns: 0, stage: null });
    expect(existsSync(join(board, "runs", "0001"))).toBe(false);
    expect(readdirSync(join(board, "runs")).some((d) => d.startsWith("0001.reset-"))).toBe(true);
  }, 30_000);

  it("runs a code card in an allowed repo to a local branch", () => {
    const repo = tempDir("tequio-repo-");
    const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# demo\n");
    git("add", "-A");
    git("-c", "user.name=T", "-c", "user.email=t@localhost", "commit", "-q", "-m", "init");

    const board = join(tempDir(), ".board");
    tequio(board, "init");
    expect(tequio(board, "new", "Fix", "it", "--type", "code", "--repo", repo)).toMatchObject({ code: 1, err: expect.stringMatching(/not on repos\.allow/) });
    const config = join(board, "config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace("allow: []", `allow: [${JSON.stringify(repo)}]`));
    expect(tequio(board, "new", "Fix", "it", "--type", "code").err).toMatch(/needs --repo/);
    expect(tequio(board, "new", "Fix", "it", "--type", "code", "--repo", repo, "--ready").out).toContain("Created 0001");
    expect(tequio(board, "show", "1").out).toContain(`type:    code (repo ${repo})`);

    const card = join(board, "cards", readdirSync(join(board, "cards"))[0]!);
    writeFileSync(card, readFileSync(card, "utf8").replace("gate_plan: null", "gate_plan: false"));
    expect(tequio(board, "run", "1", "--executor", "fake").out).toContain("Card 0001: review");
    expect(tequio(board, "show", "1").out).toContain("branch:  tequio/0001-fix-it (from ");
    expect(tequio(board, "approve", "1").out).toContain("Card 0001 is done. Branch tequio/0001-fix-it is ready to merge.");
    expect(git("branch", "--list", "tequio/*").trim()).toBe("tequio/0001-fix-it");
  });

  it("adds a research card's drafts to the Backlog after asking", () => {
    const board = join(tempDir(), ".board");
    expect(tequio(board, "init", "--vault", "").code).toBe(0);
    expect(tequio(board, "new", "Triage", "issues", "--ready").code).toBe(0);
    const card = join(board, "cards", readdirSync(join(board, "cards"))[0]!);
    writeFileSync(card, readFileSync(card, "utf8").replace("gate_plan: null", "gate_plan: false"));
    expect(tequio(board, "run", "1", "--executor", "fake").out).toContain("Card 0001: review");
    const dir = join(board, "runs", "0001", "work", "cards");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0002-fix.card.md"), '---\nid: "0002"\ntitle: "Fix the parser"\ntype: research\nstatus: backlog\n---\n## Goal\nFix it.\n');
    writeFileSync(join(dir, "0003-bad.md"), "x");
    expect(tequio(board, "show", "1").out).toContain("drafts:  1 to add (tequio add-drafts 0001); 1 invalid");

    const asked = tequio(board, "add-drafts", "1");
    expect(asked.code).toBe(1);
    expect(asked.out).toContain("Card 0001: add 1 card draft to the Backlog:\n  0002 Fix the parser [research]");
    expect(asked.out).toContain("Left out:\n  0003-bad.md: Card files are named NNNN-title.card.md.");
    expect(asked.err).toContain("pass --yes");
    expect(existsSync(join(board, "cards", "0002-fix-the-parser.card.md"))).toBe(false);

    expect(tequio(board, "add-drafts", "1", "--yes").out).toContain("Added 1 card to Backlog: 0002. 1 draft was left out.");
    expect(readCard(join(board, "cards", "0002-fix-the-parser.card.md")).fm.status).toBe("backlog");
    expect(tequio(board, "show", "1").out).toContain("drafts:  1 invalid; added as 0002");
  });

  it("prints usage errors without a stack trace", () => {
    const board = join(tempDir(), ".board");
    const res = tequio(board, "show", "1");
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/^tequio: No config at .*Run `tequio init` first/);
    expect(tequio(board, "frobnicate").err).toMatch(/Unknown command/);
  });
});
