import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowOnce, answer } from "../src/actions.js";
import type { Board } from "../src/board.js";
import {
  browserHolder,
  browserLockPath,
  browserMcpServer,
  browserTools,
  hiddenBrowserTools,
  nextStageNeedsBrowser,
  openBrowserProfile,
  playwrightMcpCli,
  profileInUse,
  takeBrowser,
} from "../src/browser.js";
import { readCard } from "../src/card.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { Dispatcher } from "../src/dispatcher.js";
import { buildQueryOptions } from "../src/executors/claude.js";
import { FakeExecutor, type FakeScript } from "../src/executors/fake.js";
import { checkBrowserAction, type BrowserSession } from "../src/executors/safety.js";
import type { StageRequest } from "../src/executors/types.js";
import { runCard } from "../src/runner.js";
import { cardView } from "../src/server/views.js";
import { loadState } from "../src/state.js";
import { tempBoard, tempDir, writeCard } from "./helpers.js";

/** Every tool @playwright/mcp 0.0.83 lists (tools/list), so a new one can't slip in unnoticed. */
const ALL_PLAYWRIGHT_TOOLS = [
  "browser_close", "browser_resize", "browser_console_messages", "browser_handle_dialog", "browser_emulate_media",
  "browser_evaluate", "browser_file_upload", "browser_drop", "browser_find", "browser_fill_form", "browser_press_key",
  "browser_type", "browser_navigate", "browser_navigate_back", "browser_network_requests", "browser_network_request",
  "browser_run_code_unsafe", "browser_take_screenshot", "browser_snapshot", "browser_click", "browser_drag",
  "browser_hover", "browser_select_option", "browser_tabs", "browser_wait_for",
].map((t) => `mcp__browser__${t}`);

describe("browser stop rules", () => {
  const check = (tool: string, input: Record<string, unknown>, session: BrowserSession = {}) => checkBrowserAction(tool, input, session);

  it.each([
    ["browser_click", { element: "Place order button", target: "e12" }],
    ["browser_click", { element: "Send", target: "e3" }],
    ["browser_click", { element: "Button", target: "button[type=submit]" }],
    ["browser_click", { element: "Delete account link", target: "e9" }],
    ["browser_click", { element: "Sign up", target: "e1" }],
    ["browser_type", { element: "Message body", target: "e4", text: "hi", submit: true }],
    ["browser_handle_dialog", { accept: true }],
    ["browser_drag", { startElement: "Invoice row", startTarget: "e1", endElement: "Delete bin", endTarget: "e2" }],
  ])("stops %s %j", (tool, input) => {
    const decision = check(tool, input);
    expect(decision?.block).toBeDefined();
    expect(decision!.deny).toMatch(/^Stopped:/);
  });

  it("names the element without doubling its quotes", () => {
    const decision = check("browser_click", { element: '"Place order" button (submits the order for one Tequio mug, name Tequio demo)', target: "e12" });
    expect(decision?.block?.command).toBe(`click "'Place order' button (submits the order for one Tequio mug, name Tequio demo) e12"`);
  });

  it("stops Enter after typing into a field that isn't a search box, and not after a search box", () => {
    const session: BrowserSession = {};
    expect(check("browser_type", { element: "Comment field", target: "e5", text: "hi" }, session)).toBeNull();
    expect(check("browser_press_key", { key: "Enter" }, session)?.block?.command).toBe('press Enter in "Comment field e5"');
    expect(check("browser_type", { element: "Search products", target: "e2", text: "tequio" }, session)).toBeNull();
    expect(check("browser_press_key", { key: "Enter" }, session)).toBeNull();
    expect(check("browser_press_key", { key: "ArrowDown" }, session)).toBeNull();
  });

  it.each([
    ["browser_click", { element: "Next page link", target: "e7" }],
    ["browser_click", { element: "Pricing tab", target: "e2" }],
    ["browser_hover", { element: "Buy button", target: "e2" }],
    ["browser_type", { element: "Search products", target: "e2", text: "x", submit: true }],
    ["browser_handle_dialog", { accept: false }],
    ["browser_fill_form", { fields: [{ element: "Name", target: "e1", name: "Name", type: "textbox", value: "x" }] }],
    ["browser_navigate", { url: "https://example.com/a?b=c" }],
    ["browser_tabs", { action: "new", url: "about:blank" }],
    ["browser_snapshot", {}],
  ])("lets %s %j through", (tool, input) => {
    expect(check(tool, input)).toBeNull();
  });

  it.each([
    ["browser_navigate", { url: "javascript:document.forms[0].submit()" }, /Only http and https/],
    ["browser_navigate", { url: "file:///etc/passwd" }, /Only http and https/],
    ["browser_tabs", { action: "new", url: "data:text/html,<form>" }, /Only http and https/],
    ["browser_take_screenshot", { filename: "../../../escape.png" }, /Leave out filename/],
    ["browser_click", { target: "e12" }, /Describe the element/],
  ])("denies %s %j without stopping the card", (tool, input, why) => {
    const decision = check(tool, input);
    expect(decision?.deny).toMatch(why);
    expect(decision?.block).toBeUndefined();
  });
});

describe("browser tools", () => {
  it("offers or hides every Playwright tool, and never the risky ones", () => {
    for (const mode of ["browse", "read"] as const) {
      const offered = browserTools(mode);
      const hidden = hiddenBrowserTools(mode);
      expect([...offered, ...hidden].sort()).toEqual([...ALL_PLAYWRIGHT_TOOLS].sort());
      expect(offered.filter((t) => hidden.includes(t))).toEqual([]);
      for (const risky of ["browser_evaluate", "browser_run_code_unsafe", "browser_file_upload", "browser_drop"]) {
        expect(hidden).toContain(`mcp__browser__${risky}`);
      }
    }
    expect(browserTools("read")).not.toContain("mcp__browser__browser_type");
    expect(browserTools("read")).toContain("mcp__browser__browser_click");
  });

  it("runs the pinned Playwright MCP with Tequio's profile and no API key", () => {
    process.env.ANTHROPIC_API_KEY = "sk-must-not-reach-the-browser";
    try {
      const server = browserMcpServer({ profileDir: "/b/browser-profile", outputDir: "/b/runs/0007/browser", headless: false, channel: "chrome" });
      expect(server).toMatchObject({
        type: "stdio",
        command: process.execPath,
        args: [playwrightMcpCli(), "--browser", "chrome", "--user-data-dir", "/b/browser-profile", "--output-dir", "/b/runs/0007/browser", "--block-service-workers"],
      });
      expect(server.env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(existsSync(playwrightMcpCli())).toBe(true);
      expect(browserMcpServer({ profileDir: "/p", outputDir: "/o", headless: true, channel: "msedge" }).args).toContain("--headless");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });
});

describe("browser profile and lock", () => {
  it("treats the profile as in use only while Chrome's lock names a live process", () => {
    const profile = tempDir();
    expect(profileInUse(profile)).toBeNull();
    symlinkSync(`${hostname()}-${process.pid}`, join(profile, "SingletonLock"));
    expect(profileInUse(profile)).toBe(process.pid);
    const stale = tempDir();
    symlinkSync(`${hostname()}-999999`, join(stale, "SingletonLock"));
    expect(profileInUse(stale)).toBeNull();
  });

  it("lets one card hold the browser and says who has it", () => {
    const board = tempBoard();
    const first = takeBrowser(board, "0001");
    expect("release" in first).toBe(true);
    expect(browserHolder(board)).toBe("card 0001");
    expect(takeBrowser(board, "0002")).toEqual({ busy: "card 0001" });
    (first as { release: () => void }).release();
    expect(browserHolder(board)).toBeNull();

    mkdirSync(board.browserProfileDir, { recursive: true });
    symlinkSync(`${hostname()}-${process.pid}`, join(board.browserProfileDir, "SingletonLock"));
    expect(takeBrowser(board, "0002")).toEqual({ busy: "you (Tequio's browser profile is open)" });
  });

  it("opens the profile for signing in, unless a card is using it", () => {
    const board = tempBoard();
    const child = { unref: vi.fn() };
    const open = vi.fn(() => child) as unknown as typeof spawn;
    expect(openBrowserProfile(board, DEFAULT_CONFIG, open)).toMatch(/Opened Google Chrome with Tequio's browser profile/);
    expect(open).toHaveBeenCalledWith(
      "open",
      ["-na", "Google Chrome", "--args", `--user-data-dir=${board.browserProfileDir}`, "--no-first-run", "--no-default-browser-check"],
      expect.anything(),
    );
    writeFileSync(browserLockPath(board), `${process.pid}\n0003`);
    expect(() => openBrowserProfile(board, DEFAULT_CONFIG, open)).toThrow(/in use by card 0003/);
  });
});

describe("executor options for browser stages", () => {
  const browser = { profileDir: "/b/browser-profile", outputDir: "/b/runs/0007/browser", headless: false, channel: "chrome" };
  const req = (over: Partial<StageRequest>): StageRequest => ({
    cardId: "0007",
    stage: "implement",
    attempt: 1,
    workDir: tempDir(),
    writableDirs: [],
    capabilities: ["read_files", "browser"],
    model: "m",
    systemPrompt: "s",
    prompt: "p",
    outputSchema: {},
    limits: { maxTurns: 5, maxUsd: 1 },
    signal: new AbortController().signal,
    onEvent: () => {},
    browser,
    ...over,
  });
  const ctx = (over = {}) => ({ env: {}, abortController: new AbortController(), ...over });
  const hookBase = { session_id: "s", transcript_path: "t", cwd: "/", hook_event_name: "PreToolUse" as const, tool_use_id: "u" };
  const signal = { signal: new AbortController().signal };

  it("adds the browser MCP server with exactly the stage's tools", () => {
    const options = buildQueryOptions(req({}), ctx());
    expect(options.mcpServers).toEqual({ browser: browserMcpServer(browser) });
    expect(options.strictMcpConfig).toBe(true);
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.allowedTools).toEqual(expect.arrayContaining(browserTools("browse")));
    expect(options.disallowedTools).toEqual(hiddenBrowserTools("browse"));

    const verify = buildQueryOptions(req({ stage: "verify", capabilities: ["read_files", "browser_read"] }), ctx());
    expect(verify.allowedTools).not.toContain("mcp__browser__browser_type");
    expect(verify.disallowedTools).toContain("mcp__browser__browser_type");
    expect(buildQueryOptions(req({ capabilities: ["read_files"] }), ctx())).not.toHaveProperty("mcpServers");
  });

  it("refuses a browser stage without a browser profile", () => {
    expect(() => buildQueryOptions(req({ browser: undefined }), ctx())).toThrow(/browser but no browser profile/);
  });

  it("stops outward browser actions, and lets exactly one through on Allow once", async () => {
    const blocked: unknown[] = [];
    const allowed: unknown[] = [];
    const run = (allowOnce: boolean) => {
      const options = buildQueryOptions(req({ browser: { ...browser, allowOnce } }), ctx({ onBlocked: (a: unknown) => blocked.push(a), onAllowedOnce: (a: unknown) => allowed.push(a) }));
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      return (tool: string, tool_input: Record<string, unknown>) => hook({ ...hookBase, tool_name: `mcp__browser__${tool}`, tool_input }, "u", signal);
    };
    const plain = run(false);
    expect(await plain("browser_click", { element: "Next page", target: "e1" })).toEqual({});
    expect(await plain("browser_click", { element: "Place order", target: "e2" })).toMatchObject({ continue: false, hookSpecificOutput: { permissionDecision: "deny" } });
    expect(blocked).toEqual([{ command: 'click "Place order e2"', reason: expect.stringMatching(/submits, sends, buys/), allowable: true }]);
    expect(await plain("browser_evaluate", { function: "() => 1" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });

    const once = run(true);
    expect(await once("browser_click", { element: "Place order", target: "e2" })).toEqual({});
    expect(allowed).toHaveLength(1);
    expect(await once("browser_click", { element: "Confirm payment", target: "e3" })).toMatchObject({ continue: false });
  });
});

/* ---------- runs ---------- */

function browseCard(id = "0007", type = "browse", extra = "") {
  return `---
id: "${id}"
title: Collect the invoice ${id}
type: ${type}
status: ready
gate_plan: false
${extra}---
## Goal
Download this month's invoice.

## Acceptance criteria
- The invoice total is reported
`;
}

function setup(script: FakeScript = {}, config: Partial<Config> = {}) {
  const board = tempBoard();
  writeCard(board, browseCard(), "0007-collect.card.md");
  const fake = new FakeExecutor(script);
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const deps = { board, config: cfg, getExecutor: () => fake, now: () => new Date("2026-10-23T12:00:00Z") };
  return { board, fake, deps, run: (id = "7") => runCard(deps, id), ctx: () => ({ board, config: cfg }), runDir: board.runDir("0007") };
}

const fm = (board: Board, id = "7") => readCard(board.findCardPath(id)).fm;

describe("browse cards", () => {
  afterEach(() => vi.restoreAllMocks());

  it("run with the browser in Research, Implement and Verify, and give it back after each stage", async () => {
    const held: (string | null)[] = [];
    const t = setup({
      research: (r) => (held.push(browserHolder(t.board)), {}),
      implement: (r) => (held.push(browserHolder(t.board)), {}),
    });
    expect((await t.run()).status).toBe("review");
    const [research, plan, implement, verify] = t.fake.requests;
    const browser = { profileDir: t.board.browserProfileDir, outputDir: join(t.runDir, "browser"), headless: false, channel: "chrome" };
    expect(research).toMatchObject({ workDir: t.runDir, capabilities: ["read_files", "web_search", "web_fetch", "browser"], browser });
    expect(plan!.browser).toBeUndefined();
    expect(implement).toMatchObject({ capabilities: ["read_files", "write_files", "browser"], writableDirs: [join(t.runDir, "work")], browser });
    expect(verify).toMatchObject({ capabilities: ["read_files", "browser_read"], browser });
    expect(implement!.systemPrompt).toContain("Rules for the browser");
    expect(held).toEqual(["card 0007", "card 0007"]);
    expect(existsSync(browserLockPath(t.board))).toBe(false);
  });

  it("wait in In progress while someone else has the browser, then continue", async () => {
    const t = setup();
    writeFileSync(browserLockPath(t.board), `${process.ppid}\n0009`);
    const first = await t.run();
    expect(first).toMatchObject({ status: "in_progress", waitingForBrowser: "card 0009" });
    expect(t.fake.requests).toHaveLength(0);
    expect(loadState(t.runDir)!.next).toMatchObject({ stage: "research" });
    expect(cardView(t.board, DEFAULT_CONFIG, readCard(t.board.findCardPath("7"))).waitingForBrowser).toBe("card 0009");

    writeFileSync(browserLockPath(t.board), "");
    expect((await t.run()).status).toBe("review");
  });

  it("stop before an outward action; Allow once resumes the session with one pass", async () => {
    const t = setup({
      implement: { outcome: "blocked", blocked: { command: 'click "Place order"', reason: "it looks like it buys something", allowable: true } },
      "implement@resume": { allowedOnce: { command: 'click "Place order"', reason: "it looks like it buys something" } },
    });
    const first = await t.run();
    expect(first.status).toBe("waiting");
    expect(first.question).toMatch(/^Stopped before an outward action in the browser: click "Place order" .* Allow it once/);
    expect(cardView(t.board, DEFAULT_CONFIG, readCard(t.board.findCardPath("7")))).toMatchObject({ answerKind: "blocked", canAllowOnce: true });

    expect(allowOnce(t.ctx(), "7")).toMatch(/Allowed once/);
    expect((await t.run()).status).toBe("review");
    const resumed = t.fake.requests.find((r) => r.resume)!;
    expect(resumed.browser!.allowOnce).toBe(true);
    expect(resumed.resume!.message).toContain('The person allowed the action Tequio stopped: click "Place order"');
    expect(t.fake.requests.filter((r) => r.stage === "verify")[0]!.browser!.allowOnce).toBeUndefined();
    const progress = readFileSync(join(t.runDir, "PROGRESS.md"), "utf8");
    expect(progress).toContain('Went ahead with click "Place order", as you allowed.');
  });

  it("can't allow a stopped shell action", async () => {
    const t = setup({ implement: { outcome: "blocked", blocked: { command: "git push", reason: "git push sends commits to a remote" } }, "implement@resume": {} });
    await t.run();
    expect(cardView(t.board, DEFAULT_CONFIG, readCard(t.board.findCardPath("7"))).canAllowOnce).toBe(false);
    expect(() => allowOnce(t.ctx(), "7")).toThrow(/never runs/);
    answer(t.ctx(), "7", "Skip it.");
    expect((await t.run()).status).toBe("review");
    expect(t.fake.requests.find((r) => r.resume)!.browser!.allowOnce).toBeUndefined();
  });

  it("know which stage needs the browser next", async () => {
    const t = setup();
    expect(nextStageNeedsBrowser(t.board, fm(t.board))).toBe(true);
    writeCard(t.board, browseCard("0008", "research"), "0008-r.card.md");
    expect(nextStageNeedsBrowser(t.board, fm(t.board, "8"))).toBe(false);
  });
});

describe("mixed cards", () => {
  it("work in a worktree with sandboxed Bash and the browser", async () => {
    const repo = tempDir("tequio-repo-");
    const git = (...a: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { cwd: repo });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "index.html"), "<h1>hi</h1>\n");
    git("add", "-A");
    git("-c", "user.name=T", "-c", "user.email=t@localhost", "commit", "-q", "-m", "init");
    const board = tempBoard();
    writeCard(board, browseCard("0007", "mixed", `repo: ${repo}\n`), "0007-m.card.md");
    const fake = new FakeExecutor({ implement: (r) => (writeFileSync(join(r.workDir, "index.html"), "<h1>fixed</h1>\n"), {}) });
    const config = { ...DEFAULT_CONFIG, repos: { allow: [repo] } };
    expect((await runCard({ board, config, getExecutor: () => fake }, "7")).status).toBe("review");
    const [, , implement, verify] = fake.requests;
    expect(implement).toMatchObject({ workDir: board.worktreeDir("0007"), capabilities: ["read_files", "write_files", "bash", "browser"] });
    expect(implement!.sandbox).toBeDefined();
    expect(implement!.browser).toBeDefined();
    expect(verify!.capabilities).toEqual(["read_files", "bash", "browser_read"]);
    expect(implement!.systemPrompt).toMatch(/Rules for code cards[\s\S]*Rules for the browser/);
    expect(execFileSync("git", ["log", "--format=%s", "tequio/0007-collect-the-invoice-0007"], { cwd: repo, encoding: "utf8" })).toContain("implement attempt 1");
  });
});

describe("concurrency", () => {
  const dispatchers: Dispatcher[] = [];
  afterEach(async () => {
    await Promise.all(dispatchers.splice(0).map((d) => d.stop()));
  });

  it("doesn't spend a slot on a browser card while the browser is taken", () => {
    const board = tempBoard();
    writeCard(board, browseCard("0001"), "0001-a.card.md");
    writeCard(board, browseCard("0002"), "0002-b.card.md");
    writeCard(board, browseCard("0003", "research"), "0003-c.card.md");
    const fake = new FakeExecutor({}, { delayMs: 50 });
    const d = new Dispatcher({ board, config: { ...DEFAULT_CONFIG, concurrency: 3 }, getExecutor: () => fake }, {}, { watch: false });
    dispatchers.push(d);
    writeFileSync(browserLockPath(board), `${process.ppid}\n0009`);
    expect(d.tick()).toEqual(["0003"]);
    writeFileSync(browserLockPath(board), "");
    expect(d.tick()).toEqual(["0001"]);
  });

  it("runs cards side by side, but only one browser stage at a time", async () => {
    const board = tempBoard();
    let active = 0;
    let maxActive = 0;
    let browserActive = 0;
    let maxBrowser = 0;
    const slow = async (r: StageRequest) => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (r.browser) maxBrowser = Math.max(maxBrowser, ++browserActive);
      await new Promise((res) => setTimeout(res, 15));
      if (r.browser) browserActive--;
      active--;
      return {};
    };
    const fake = new FakeExecutor({ research: slow, plan: slow, implement: slow, verify: slow });
    writeCard(board, browseCard("0001"), "0001-a.card.md");
    writeCard(board, browseCard("0002"), "0002-b.card.md");
    writeCard(board, browseCard("0003", "research"), "0003-c.card.md");
    const d = new Dispatcher({ board, config: { ...DEFAULT_CONFIG, concurrency: 3 }, getExecutor: () => fake }, {}, { watch: false, debounceMs: 5, rescanMs: 20 });
    dispatchers.push(d);
    await d.start();
    await vi.waitFor(() => expect(["1", "2", "3"].map((id) => fm(board, id).status)).toEqual(["review", "review", "review"]), { timeout: 5000 });
    expect(maxActive).toBeGreaterThan(1);
    expect(maxBrowser).toBe(1);
  });
});
