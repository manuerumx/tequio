import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Board } from "../src/board.js";
import { CONFIG_TEMPLATE, DEFAULT_CONFIG, type Config } from "../src/config.js";
import { Dispatcher } from "../src/dispatcher.js";
import { FakeExecutor } from "../src/executors/fake.js";
import { createApp } from "../src/server/app.js";
import { BoardWatcher } from "../src/server/events.js";
import { loadOrCreateToken } from "../src/server/security.js";
import { LiveConfig, readSettings, updateSettings } from "../src/settings.js";
import type { BoardResponse, SettingsResponse, SettingsValues } from "../src/shared/api-types.js";
import { PRD_CARD, tempBoard, tempDir, writeCard } from "./helpers.js";

function gitRepo(): string {
  const dir = tempDir("tequio-settings-repo-");
  const g = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  g("init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# r\n");
  g("add", "-A");
  g("-c", "user.name=T", "-c", "user.email=t@localhost", "commit", "-q", "-m", "init");
  return dir;
}

const text = (board: Board) => readFileSync(board.configPath, "utf8");

/** Lines that differ between two texts of the same length (in lines), as [before, after]. */
function changedLines(before: string, after: string): [string, string][] {
  const a = before.split("\n");
  const b = after.split("\n");
  expect(b.length).toBe(a.length);
  return a.flatMap((line, i) => (line === b[i] ? [] : [[line, b[i]!] as [string, string]]));
}

function save<S extends keyof SettingsValues>(board: Board, section: S, change: (v: SettingsValues[S]) => SettingsValues[S]) {
  const s = readSettings(board);
  return updateSettings(board, section, change(structuredClone(s.values[section])), s.version);
}

describe("readSettings", () => {
  it("reads config.yaml into the sections the board edits", () => {
    const board = tempBoard();
    const s = readSettings(board);
    expect(s.values.general).toEqual({ planGate: true, maxTurns: 60, maxUsd: 5, concurrency: 1, verifyRetries: 2 });
    expect(s.values.stages.plan).toEqual({ executor: "claude", model: "claude-opus-5-5" });
    expect(s.values.repos).toEqual([]);
    expect(s.values.opencode.models).toEqual(DEFAULT_CONFIG.opencode.models);
    expect(s.values.notes).toEqual({ vault: null });
    expect(s.claudeModels).toContain("claude-sonnet-5-5");
    expect(s.version).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("updateSettings", () => {
  it("changes only the edited values and keeps every comment where it was", () => {
    const board = tempBoard();
    const before = text(board);
    save(board, "general", (g) => ({ ...g, concurrency: 3, maxUsd: 7.5 }));
    expect(changedLines(before, text(board))).toEqual([
      ["  max_usd: 5", "  max_usd: 7.5"],
      ["concurrency: 1              # cards running at once", "concurrency: 3              # cards running at once"],
    ]);
    expect(board.loadConfig()).toMatchObject({ concurrency: 3, budget: { max_usd: 7.5, max_turns: 60 } });
  });

  it("edits a stage inside its flow map", () => {
    const board = tempBoard();
    const before = text(board);
    save(board, "stages", (s) => ({ ...s, verify: { executor: "claude", model: "claude-haiku-5-5" } }));
    expect(changedLines(before, text(board))).toEqual([
      ["  verify:    { executor: claude, model: claude-sonnet-5-5 }", "  verify:    { executor: claude, model: claude-haiku-5-5 }"],
    ]);
  });

  it("leaves unchanged values as you wrote them", () => {
    const board = tempBoard();
    writeFileSync(board.configPath, text(board).replace("  max_usd: 5", "  max_usd: 5.00").replace("model: claude-opus-5-5 }", 'model: "claude-opus-5-5" }'));
    const before = text(board);
    save(board, "general", (g) => ({ ...g, concurrency: 2 }));
    save(board, "stages", (s) => s);
    expect(changedLines(before, text(board))).toEqual([["concurrency: 1              # cards running at once", "concurrency: 2              # cards running at once"]]);
  });

  it("writes nothing when nothing changed", () => {
    const board = tempBoard();
    const before = text(board);
    save(board, "browser", (b) => b);
    expect(text(board)).toBe(before);
  });

  it("adds, edits and removes repos, keeping the allow line's comment", () => {
    const board = tempBoard();
    const a = gitRepo();
    const b = gitRepo();
    save(board, "repos", () => [{ path: a, setup: null, test: "npm test", pr: { remote: null, base: null } }]);
    const allowLine = CONFIG_TEMPLATE.split("\n").find((l) => l.startsWith("  allow:"))!;
    expect(text(board)).toContain(`${allowLine.replace("[]", "  ")}\n    - { path: ${a}, test: npm test, pr: true }\n\nopencode:`);
    expect(board.loadConfig().repos.allow).toEqual([{ path: a, test: "npm test", pr: true }]);

    // A second repo is added below; the first entry's line is kept as it was.
    const firstLine = `    - { path: ${a}, test: npm test, pr: true }`;
    save(board, "repos", (r) => [...r, { path: b, setup: null, test: null, pr: { remote: "upstream", base: "develop" } }]);
    expect(text(board)).toContain(`${firstLine}\n    - { path: ${b}, pr: { remote: upstream, base: develop } }\n`);
    expect(readSettings(board).values.repos[1]).toEqual({ path: b, setup: null, test: null, pr: { remote: "upstream", base: "develop" } });

    // Back to empty: the file is the template again, byte for byte.
    save(board, "repos", () => []);
    expect(text(board)).toBe(CONFIG_TEMPLATE);
    expect(board.loadConfig().repos.allow).toEqual([]);
  });

  it("refuses repos that don't exist, aren't git repos, or are listed twice", () => {
    const board = tempBoard();
    const before = text(board);
    const repo = (path: string) => ({ path, setup: null, test: null, pr: null });
    expect(() => save(board, "repos", () => [repo("/nowhere/at/all")])).toThrow(/doesn't exist/);
    expect(() => save(board, "repos", () => [repo(tempDir())])).toThrow(/is not a git repository/);
    const a = gitRepo();
    expect(() => save(board, "repos", () => [repo(a), repo(`${a}/`)])).toThrow(/is listed twice/);
    expect(text(board)).toBe(before);
  });

  it("keeps the comments of OpenCode models that stay", () => {
    const board = tempBoard();
    save(board, "opencode", (o) => ({ models: [...o.models.filter((m) => m !== "opencode/big-pickle"), "opencode/new-model-free"] }));
    const t = text(board);
    expect(t).toContain("    - opencode/glm-5.3-flash-free       # no training on prompts, zero retention\n");
    expect(t).toContain("    - opencode/mimo-v2.6-flash-free     # free period: prompts may be used to improve the model\n    - opencode/new-model-free\n");
    expect(t).not.toContain("big-pickle");
    expect(board.loadConfig().opencode.models).toHaveLength(4);
  });

  it("refuses removing an OpenCode model a stage still uses", () => {
    const board = tempBoard();
    save(board, "stages", (s) => ({ ...s, research: { executor: "opencode", model: "opencode/big-pickle" } }));
    const before = text(board);
    expect(() => save(board, "opencode", (o) => ({ models: o.models.filter((m) => m !== "opencode/big-pickle") }))).toThrow(
      /stages\.research: opencode\/big-pickle is not on opencode\.models/,
    );
    expect(text(board)).toBe(before);
  });

  it("refuses invalid values and leaves the file byte for byte as it was", () => {
    const board = tempBoard();
    const before = text(board);
    expect(() => save(board, "general", (g) => ({ ...g, concurrency: 0 }))).toThrow(/general\.concurrency/);
    expect(() => save(board, "opencode", () => ({ models: ["not-opencode"] }))).toThrow(/must look like "opencode\/<model-id>"/);
    expect(() => save(board, "browser", (b) => ({ ...b, channel: "firefox" as never }))).toThrow(/browser\.channel/);
    expect(() => updateSettings(board, "general", { planGate: true }, readSettings(board).version)).toThrow(/general\.maxTurns/);
    expect(() => updateSettings(board, "secrets", {}, readSettings(board).version)).toThrow(/Unknown settings section secrets/);
    expect(text(board)).toBe(before);
  });

  it("refuses a save when config.yaml changed since it was read", () => {
    const board = tempBoard();
    const s = readSettings(board);
    writeFileSync(board.configPath, text(board).replace("concurrency: 1", "concurrency: 2"));
    expect(() => updateSettings(board, "general", { ...s.values.general, maxTurns: 10 }, s.version)).toThrow(/changed on disk since you opened Settings/);
    expect(board.loadConfig()).toMatchObject({ concurrency: 2, budget: { max_turns: 60 } });
  });

  it("sets and clears the vault, which must be a folder", () => {
    const board = tempBoard();
    const vault = tempDir("tequio-vault-");
    expect(() => save(board, "notes", () => ({ vault: join(vault, "missing") }))).toThrow(/is not a folder/);
    save(board, "notes", () => ({ vault }));
    expect(text(board)).toContain(`  vault: ${vault}               # Obsidian vault path`);
    save(board, "notes", () => ({ vault: null }));
    expect(text(board)).toContain("  vault: null               # Obsidian vault path");
  });

  it("still works on a hand-written config.yaml without the usual keys", () => {
    const board = tempBoard();
    writeFileSync(board.configPath, "version: 1\nconcurrency: 2 # mine\n");
    save(board, "general", (g) => ({ ...g, concurrency: 4, maxTurns: 30 }));
    const t = text(board);
    expect(t).toContain("concurrency: 4 # mine");
    expect(board.loadConfig()).toMatchObject({ concurrency: 4, budget: { max_turns: 30, max_usd: 5 } });
    const a = gitRepo();
    save(board, "repos", () => [{ path: a, setup: null, test: null, pr: null }]);
    expect(board.loadConfig().repos.allow).toEqual([a]);
  });
});

describe("LiveConfig", () => {
  it("follows config.yaml and keeps the last good settings while it's invalid", () => {
    const board = tempBoard();
    const onProblem = vi.fn();
    const live = new LiveConfig(board.configPath, board.loadConfig(), onProblem);
    expect(live.get().concurrency).toBe(1);

    writeFileSync(board.configPath, CONFIG_TEMPLATE.replace("concurrency: 1", "concurrency: 3"));
    expect(live.get().concurrency).toBe(3);
    expect(live.error).toBeNull();

    writeFileSync(board.configPath, CONFIG_TEMPLATE.replace("concurrency: 1", "concurrency: zero"));
    expect(live.get().concurrency).toBe(3);
    live.get();
    expect(live.error).toMatch(/concurrency/);
    expect(onProblem).toHaveBeenCalledTimes(1);
    expect(onProblem.mock.calls[0]![0]).toMatch(/Using the last good settings/);

    writeFileSync(board.configPath, CONFIG_TEMPLATE.replace("concurrency: 1", "concurrency: 2"));
    expect(live.get().concurrency).toBe(2);
    expect(live.error).toBeNull();
  });
});

describe("the dispatcher with live settings", () => {
  it("uses the concurrency in config.yaml now, not the one it started with", async () => {
    const board = tempBoard();
    const card = (id: string) => PRD_CARD.replace("gate_plan: true", "gate_plan: false").replace("id: 0007", `id: "${id}"`);
    writeCard(board, card("0001"), "0001-a.card.md");
    writeCard(board, card("0002"), "0002-b.card.md");
    const fake = new FakeExecutor({}, { delayMs: 50 });
    const startup: Config = { ...DEFAULT_CONFIG, concurrency: 1 };
    const live = new LiveConfig(board.configPath, startup);
    const d = new Dispatcher({ board, config: startup, getExecutor: () => fake }, {}, { watch: false, rescanMs: 60_000, config: () => live.get() });

    writeFileSync(board.configPath, CONFIG_TEMPLATE.replace("concurrency: 1", "concurrency: 2"));
    expect(d.tick()).toEqual(["0001", "0002"]);
    await d.idle();
  });
});

describe("settings from the board", () => {
  function server(board: Board) {
    const token = loadOrCreateToken(board);
    let error: string | null = null;
    const app = createApp({
      board,
      config: () => board.loadConfig(),
      token,
      port: () => 4310,
      watcher: new BoardWatcher(board, 10),
      onChange: vi.fn(),
      configError: () => error,
    });
    const headers = { cookie: `tequio_token=${token}`, "content-type": "application/json", "x-tequio": "1", origin: "http://127.0.0.1:4310" };
    const req = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
      app.request(`http://127.0.0.1:4310${path}`, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { req, setError: (e: string | null) => (error = e) };
  }

  it("reads, saves, and refuses stale or header-less saves", async () => {
    const board = tempBoard();
    const s = server(board);
    const got = (await (await s.req("GET", "/api/settings")).json()) as SettingsResponse;
    expect(got.values.general.concurrency).toBe(1);

    const values = { ...got.values.general, concurrency: 2 };
    expect((await s.req("PUT", "/api/settings/general", { version: got.version, values }, { "x-tequio": "" })).status).toBe(403);
    expect(board.loadConfig().concurrency).toBe(1);

    const ok = await s.req("PUT", "/api/settings/general", { version: got.version, values });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { message: string; settings: SettingsResponse };
    expect(body.message).toBe("Saved to config.yaml.");
    expect(body.settings.values.general.concurrency).toBe(2);
    expect(board.loadConfig().concurrency).toBe(2);

    const stale = await s.req("PUT", "/api/settings/general", { version: got.version, values: { ...values, concurrency: 5 } });
    expect(stale.status).toBe(409);
    expect(board.loadConfig().concurrency).toBe(2);

    const bad = await s.req("PUT", "/api/settings/general", { version: body.settings.version, values: { ...values, maxUsd: -1 } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/general\.maxUsd/);
  });

  it("tells the board when config.yaml changes", async () => {
    const board = tempBoard();
    const watcher = new BoardWatcher(board, 10, { rescanMs: 60_000, fileEvents: false });
    await watcher.start();
    const seen = vi.fn();
    watcher.on("config", seen);
    watcher.rescan();
    expect(seen).not.toHaveBeenCalled();
    writeFileSync(board.configPath, `${text(board)}\n# edited by hand\n`);
    watcher.rescan();
    expect(seen).toHaveBeenCalledTimes(1);
    watcher.rescan();
    expect(seen).toHaveBeenCalledTimes(1);
    await watcher.close();
  });

  it("reports a broken config.yaml on the board", async () => {
    const board = tempBoard();
    const s = server(board);
    s.setError("config.yaml is invalid:\n  concurrency: expected number");
    mkdirSync(board.cardsDir, { recursive: true });
    const res = (await (await s.req("GET", "/api/board")).json()) as BoardResponse;
    expect(res.configError).toMatch(/concurrency: expected number/);
  });
});
