import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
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

    const run = tequio(board, "run", "1", "--executor", "fake");
    expect(run.code).toBe(0);
    expect(run.out).toContain("▸ research · claude-sonnet-5-5");
    expect(run.out).toContain("Card 0001: review · 4 turns · $0.00 (estimate)");

    const cardPath = join(board, "cards", "0001-compare-static-site-generators.card.md");
    expect(readCard(cardPath).fm.status).toBe("review");
    expect(tequio(board, "show", "1").out).toContain("status:  review (stage verify)");

    const reset = tequio(board, "reset", "1");
    expect(reset.out).toContain("Card 0001 is ready again. Previous spend: 4 turns, $0.00.");
    expect(readCard(cardPath).fm).toMatchObject({ status: "ready", turns: 0, stage: null });
    expect(existsSync(join(board, "runs", "0001"))).toBe(false);
    expect(readdirSync(join(board, "runs")).some((d) => d.startsWith("0001.reset-"))).toBe(true);
  }, 30_000);

  it("prints usage errors without a stack trace", () => {
    const board = join(tempDir(), ".board");
    const res = tequio(board, "show", "1");
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/^tequio: No config at .*Run `tequio init` first/);
    expect(tequio(board, "frobnicate").err).toMatch(/Unknown command/);
  });
});
