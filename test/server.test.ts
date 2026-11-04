import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCard } from "../src/card.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { FakeExecutor } from "../src/executors/fake.js";
import { runCard } from "../src/runner.js";
import { createApp } from "../src/server/app.js";
import { BoardWatcher, JsonlTail } from "../src/server/events.js";
import { loadOrCreateToken } from "../src/server/security.js";
import type { BoardResponse, CardDetail, CardView, CompareRun, DraftsPreview } from "../src/shared/api-types.js";
import type { Executor } from "../src/executors/types.js";
import type { ExecutorName } from "../src/types.js";
import { PRD_CARD, tempBoard, tempDir, writeCard } from "./helpers.js";

const ORIGIN = "http://127.0.0.1:4310";

function setup(opts: { config?: Partial<Config>; webRoot?: string; getExecutor?: (name: ExecutorName) => Executor } = {}) {
  const board = tempBoard();
  const config: Config = { ...DEFAULT_CONFIG, ...opts.config };
  const token = loadOrCreateToken(board);
  const watcher = new BoardWatcher(board, 10);
  const onChange = vi.fn();
  const app = createApp({ board, config: () => config, token, port: () => 4310, watcher, onChange, webRoot: opts.webRoot, heartbeatMs: 50, getExecutor: opts.getExecutor });
  const cookie = `tequio_token=${token}`;
  const get = (path: string, headers: Record<string, string> = {}) => app.request(`${ORIGIN}${path}`, { headers: { cookie, ...headers } });
  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`${ORIGIN}${path}`, {
      method,
      headers: { cookie, "content-type": "application/json", "x-tequio": "1", origin: ORIGIN, ...headers },
      body: JSON.stringify(body),
    });
  const runFake = () => runCard({ board, config, getExecutor: () => new FakeExecutor() }, "7");
  return { board, config, token, watcher, onChange, app, get, send, runFake };
}

/** Reads server-sent events one at a time. */
function sse(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(): Promise<{ event: string; data: unknown }> {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end !== -1) {
          const chunk = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: ?(.*)$/m.exec(chunk)?.[1] ?? "message";
          const data = /^data: ?(.*)$/m.exec(chunk)?.[1];
          if (event === "ping") continue;
          return { event, data: data ? JSON.parse(data) : undefined };
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buffer += decoder.decode(value, { stream: true });
      }
    },
    close: () => reader.cancel(),
  };
}

describe("security", () => {
  it("requires the token and swaps it for a strict cookie", async () => {
    const t = setup();
    expect((await t.app.request(`${ORIGIN}/api/board`)).status).toBe(401);
    const page = await t.app.request(`${ORIGIN}/`);
    expect(page.status).toBe(401);
    expect(await page.text()).toContain("Open the board with the link");
    expect((await t.app.request(`${ORIGIN}/?token=nope`)).status).toBe(401);
    const login = await t.app.request(`${ORIGIN}/?token=${t.token}`);
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toBe("/");
    expect(login.headers.get("set-cookie")).toMatch(new RegExp(`^tequio_token=${t.token}; Path=/; HttpOnly; SameSite=Strict`));
    expect((await t.get("/api/board")).status).toBe(200);
  });

  it("keeps the token across restarts in a private file", () => {
    const t = setup();
    expect(loadOrCreateToken(t.board)).toBe(t.token);
    expect(statSync(join(t.board.root, ".server-token")).mode & 0o777).toBe(0o600);
  });

  it("refuses other Host names (DNS rebinding)", async () => {
    const t = setup();
    const res = await t.app.request("http://evil.example:4310/api/board", { headers: { cookie: `tequio_token=${t.token}` } });
    expect(res.status).toBe(403);
    expect((await t.app.request(`http://localhost:4310/api/board`, { headers: { cookie: `tequio_token=${t.token}` } })).status).toBe(200);
  });

  it("only accepts same-origin JSON writes with the X-Tequio header", async () => {
    const t = setup();
    const create = { title: "X" };
    expect((await t.send("POST", "/api/cards", create, { "x-tequio": "" })).status).toBe(403);
    expect((await t.send("POST", "/api/cards", create, { origin: "https://evil.example" })).status).toBe(403);
    expect((await t.send("POST", "/api/cards", create, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await t.send("POST", "/api/cards", create, { "content-type": "text/plain" })).status).toBe(415);
    expect(t.board.cardFiles()).toHaveLength(0);
    expect((await t.send("POST", "/api/cards", create)).status).toBe(201);
  });

  it("sets a strict content security policy", async () => {
    const t = setup();
    const res = await t.get("/api/board");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("cards API", () => {
  it("lists cards with their state", async () => {
    const t = setup();
    writeCard(t.board);
    writeFileSync(join(t.board.cardsDir, "0009-broken.card.md"), "not a card");
    writeFileSync(join(t.board.cardsDir, "0010-misnamed.md"), PRD_CARD.replace("id: 0007", 'id: "0010"'));
    const board = (await (await t.get("/api/board")).json()) as BoardResponse;
    expect(board.cards).toHaveLength(1);
    expect(board.skippedFiles).toEqual([
      { name: "0010-misnamed.md", reason: expect.stringContaining("Rename it to 0010-misnamed.card.md.") },
      { name: "0009-broken.card.md", reason: "missing YAML frontmatter (--- ... ---) at the top" },
    ]);
    expect(board.cards[0]).toMatchObject({
      id: "0007",
      status: "ready",
      gatePlan: true,
      gatePlanEffective: true,
      budget: { maxTurns: 60, maxUsd: 5 },
      running: false,
      needsYou: false,
      taskWritten: true,
      hint: "tequio run 0007 (or a running tequio dispatch)",
    });
  });

  it("previews and adds a card's drafts, and shows them on the card", async () => {
    const t = setup();
    writeCard(t.board, PRD_CARD.replace("gate_plan: true ", "gate_plan: false"));
    await t.runFake();
    const dir = join(t.board.runDir("0007"), "work", "cards");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0008-next.card.md"), '---\nid: "0008"\ntitle: "Next step"\ntype: research\nstatus: backlog\n---\n## Goal\nGo on.\n');
    writeFileSync(join(dir, "0009-bad.md"), "x");
    const before = (await (await t.get("/api/board")).json()) as BoardResponse;
    expect(before.cards[0]).toMatchObject({ status: "review", drafts: { pending: 1, invalid: 1, added: [] }, canAddDrafts: true });
    const preview = (await (await t.get("/api/cards/7/drafts")).json()) as DraftsPreview;
    expect(preview).toEqual({
      cardId: "0007",
      cards: [{ file: "0008-next.card.md", id: "0008", from: null, title: "Next step", type: "research", repo: null, research: "claude", implement: "claude" }],
      invalid: [{ file: "0009-bad.md", reason: "Card files are named NNNN-title.card.md." }],
      added: [],
      renumbered: false,
    });
    const res = await t.send("POST", "/api/cards/7/drafts", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ message: "Added 1 card to Backlog: 0008. 1 draft was left out.", card: { drafts: { pending: 0, added: ["0008"] }, canAddDrafts: false } });
    expect(t.onChange).toHaveBeenCalled();
    expect(readCard(t.board.findCardPath("8")).fm.status).toBe("backlog");
    const again = await t.send("POST", "/api/cards/7/drafts", {});
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toMatch(/no card drafts to add/);
    expect((await t.send("POST", "/api/cards/8/drafts", {})).status).toBe(400); // Backlog
  });

  it("creates a research card with a body, in Backlog or Ready", async () => {
    const t = setup();
    const res = await t.send("POST", "/api/cards", { title: "Pick a CMS", body: "## Goal\nPick one.", ready: true });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: "0001", title: "Pick a CMS", status: "ready", type: "research" });
    expect(readCard(t.board.findCardPath("1")).body).toBe("## Goal\nPick one.\n");
    expect(t.onChange).toHaveBeenCalled();
    expect((await t.send("POST", "/api/cards", { title: "  " })).status).toBe(400);
    // No body: the card gets the template, which doesn't count as a written task.
    expect(await (await t.send("POST", "/api/cards", { title: "Pick a host" })).json()).toMatchObject({ id: "0002", taskWritten: false });
  });

  it("creates code cards only for repos on repos.allow, and lists those repos", async () => {
    const repo = tempDir("tequio-repo-");
    const t = setup({ config: { repos: { allow: [{ path: repo, test: "npm test" }] } } });
    const board = (await (await t.get("/api/board")).json()) as BoardResponse;
    expect(board.repos).toEqual([{ label: repo, path: repo, test: "npm test" }]);

    const refused = await t.send("POST", "/api/cards", { title: "Fix it", type: "code", repo: "/somewhere/else" });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toMatch(/not on repos\.allow/);
    expect((await t.send("POST", "/api/cards", { title: "Fix it", type: "code" })).status).toBe(400);
    expect((await t.send("POST", "/api/cards", { title: "Read", repo })).status).toBe(400);

    const res = await t.send("POST", "/api/cards", { title: "Fix it", type: "code", repo });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: "0001", type: "code", repo, branch: null, status: "backlog" });
    expect(readCard(t.board.findCardPath("1")).fm.repo).toBe(repo);
  });

  it("changes a code card's repo only before it starts", async () => {
    const repo = tempDir("tequio-repo-");
    const other = tempDir("tequio-repo-");
    const t = setup({ config: { repos: { allow: [repo, other] } } });
    await t.send("POST", "/api/cards", { title: "Fix it", type: "code", repo });
    const ok = await t.send("PATCH", "/api/cards/1/settings", { repo: other });
    expect(ok.status).toBe(200);
    expect(readCard(t.board.findCardPath("1")).fm.repo).toBe(other);
    expect((await t.send("PATCH", "/api/cards/1/settings", { repo: "/not/allowed" })).status).toBe(400);
    const path = t.board.findCardPath("1");
    writeFileSync(path, readFileSync(path, "utf8").replace("status: backlog", "status: in_progress"));
    const late = await t.send("PATCH", "/api/cards/1/settings", { repo });
    expect(late.status).toBe(400);
    expect(((await late.json()) as { error: string }).error).toMatch(/only change in Backlog or Ready/);
  });

  it("creates browse cards without a repo and mixed cards only with an allowed one", async () => {
    const repo = tempDir("tequio-repo-");
    const t = setup({ config: { repos: { allow: [repo] } } });
    expect(await (await t.send("POST", "/api/cards", { title: "Get invoices", type: "browse" })).json()).toMatchObject({ type: "browse", repo: null });
    expect((await t.send("POST", "/api/cards", { title: "Fix page", type: "mixed" })).status).toBe(400);
    expect((await t.send("POST", "/api/cards", { title: "Get", type: "browse", repo })).status).toBe(400);
    expect(await (await t.send("POST", "/api/cards", { title: "Fix page", type: "mixed", repo })).json()).toMatchObject({ type: "mixed", repo });
  });

  it("serves a card's browser screenshots and nothing else from its run folder", async () => {
    const t = setup();
    writeCard(t.board);
    const dir = join(t.board.runDir("0007"), "browser");
    mkdirSync(dir, { recursive: true });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    writeFileSync(join(dir, "page-1.png"), png);
    writeFileSync(join(dir, "page.svg"), "<svg/>");
    writeFileSync(join(t.board.runDir("0007"), "state.json"), "{}");
    symlinkSync("/etc/hosts", join(dir, "hosts.png"));

    const ok = await t.get("/api/cards/7/browser/page-1.png");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(png);
    for (const bad of ["page.svg", "..%2Fstate.json", "hosts.png", "missing.png", ".hidden.png"]) {
      expect((await t.get(`/api/cards/7/browser/${bad}`)).status).toBe(404);
    }
  });

  it("allows a stopped browser action once through the actions endpoint", async () => {
    const t = setup();
    writeCard(t.board);
    const fake = new FakeExecutor({
      research: { outcome: "blocked", blocked: { command: 'click "Submit"', reason: "submits", allowable: true } },
      "research@resume": {},
    });
    await runCard({ board: t.board, config: t.config, getExecutor: () => fake }, "7");
    const view = (await (await t.get("/api/board")).json()) as BoardResponse;
    expect(view.cards[0]).toMatchObject({ answerKind: "blocked", canAllowOnce: true });
    const res = await t.send("POST", "/api/cards/7/actions/allow", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ message: "Allowed once. Card 0007 is queued.", card: { status: "in_progress" } });
  });

  it("runs a compare in the background and serves its files", async () => {
    const fake = new FakeExecutor();
    const t = setup({ getExecutor: () => fake });
    writeCard(t.board);
    const board = (await (await t.get("/api/board")).json()) as BoardResponse;
    expect(board.opencodeModels).toEqual(DEFAULT_CONFIG.opencode.models);
    const res = await t.send("POST", "/api/cards/7/compare", { model: "opencode/big-pickle" });
    expect(res.status).toBe(202);
    const { run } = (await res.json()) as { run: string };
    await vi.waitFor(async () => {
      const runs = (await (await t.get("/api/cards/7/compare")).json()) as CompareRun[];
      expect(runs).toEqual([{ name: run, running: false, files: ["compare.md", "research.claude.md", "research.opencode.md"] }]);
    });
    const md = await (await t.get(`/api/cards/7/compare/${run}/compare.md`)).text();
    expect(md).toContain("`opencode/big-pickle`");
    expect((await t.get(`/api/cards/7/compare/${run}/state.json`)).status).toBe(404);
    expect((await t.send("POST", "/api/cards/7/compare", { model: "opencode/paid" })).status).toBe(400);
  });

  it("switches a card's Research between Claude and an allowed OpenCode model", async () => {
    const t = setup();
    writeCard(t.board);
    const res = await t.send("PATCH", "/api/cards/7/settings", { researchExecutor: "opencode/big-pickle" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { card: CardView }).card.researchExecutor).toBe("opencode/big-pickle");
    expect((await t.send("PATCH", "/api/cards/7/settings", { researchExecutor: "opencode/nope" })).status).toBe(400);
  });

  it("edits the body and reports conflicts", async () => {
    const t = setup();
    writeCard(t.board);
    const detail = (await (await t.get("/api/cards/7")).json()) as CardDetail;
    expect(detail.body).toContain("Pick a vector DB");
    const ok = await t.send("PUT", "/api/cards/7/body", { body: "## Goal\nChanged.", baseHash: detail.bodyHash });
    expect(ok.status).toBe(200);
    const stale = await t.send("PUT", "/api/cards/7/body", { body: "Mine.", baseHash: detail.bodyHash });
    expect(stale.status).toBe(409);
    expect(readCard(t.board.findCardPath("7")).body).toBe("## Goal\nChanged.\n");
  });

  it("moves cards between Backlog and Ready only", async () => {
    const t = setup();
    writeCard(t.board, PRD_CARD.replace("status: ready", "status: backlog"));
    const res = await t.send("POST", "/api/cards/7/move", { to: "ready" });
    expect(await res.json()).toMatchObject({ message: "Card 0007 is ready.", card: { status: "ready" } });
    const bad = await t.send("POST", "/api/cards/7/move", { to: "ready" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Card 0007 is ready; only backlog cards move to Ready." });
    expect((await t.send("POST", "/api/cards/7/move", { to: "done" })).status).toBe(400);
  });

  it("runs gate actions and asks for text where needed", async () => {
    const t = setup();
    writeCard(t.board);
    await t.runFake(); // stops at the plan gate
    expect((await t.send("POST", "/api/cards/7/actions/revise", {})).status).toBe(400);
    const res = await t.send("POST", "/api/cards/7/actions/approve", {});
    expect(await res.json()).toMatchObject({ card: { status: "in_progress", waitingFor: null } });
    expect(t.onChange).toHaveBeenCalled();
    expect((await t.send("POST", "/api/cards/7/actions/frobnicate", {})).status).toBe(404);
    expect((await t.send("POST", "/api/cards/42/actions/approve", {})).status).toBe(404);
  });

  it("changes the plan gate and budget", async () => {
    const t = setup();
    writeCard(t.board);
    const res = await t.send("PATCH", "/api/cards/7/settings", { gatePlan: null, budget: { maxUsd: 8 } });
    expect(await res.json()).toMatchObject({
      message: "Card 0007 plan gate: default (on). Card 0007 budget: 60 turns, $8.",
      card: { gatePlan: null, gatePlanEffective: true, budget: { maxUsd: 8 } },
    });
  });

  it("serves allow-listed run files only", async () => {
    const t = setup();
    writeCard(t.board);
    await t.runFake();
    const plan = await t.get("/api/cards/7/files/plan.md");
    expect(plan.headers.get("content-type")).toMatch(/^text\/markdown/);
    expect(await plan.text()).toContain("# Fake plan");
    expect((await t.get("/api/cards/7/files/state.json")).status).toBe(404);
    expect((await t.get("/api/cards/7/files/..%2F..%2Fconfig.yaml")).status).toBe(404);
    expect((await t.get("/api/cards/7/files/result.md")).status).toBe(404); // not written yet
    const detail = (await (await t.get("/api/cards/7")).json()) as CardDetail;
    expect(detail.files.map((f) => f.name)).toEqual(["research.md", "plan.md", "PROGRESS.md"]);
    expect(detail.logs).toEqual(["research", "plan"]);
  });
});

describe("live updates", () => {
  it("streams card changes", async () => {
    const t = setup();
    writeCard(t.board);
    const stream = sse(await t.get("/api/events"));
    expect((await stream.next()).event).toBe("ready");
    t.watcher.emit("card", "0007");
    const ev = await stream.next();
    expect(ev).toMatchObject({ event: "card", data: { type: "card", id: "0007", card: { title: "Compare vector databases for Distill" } } });
    t.watcher.emit("card", "0099");
    expect(await stream.next()).toMatchObject({ data: { id: "0099", card: null } });
    t.watcher.emit("run", "0007", "plan.md");
    expect(await stream.next()).toMatchObject({ event: "run", data: { id: "0007", file: "plan.md" } });
    t.watcher.emit("files");
    expect(await stream.next()).toEqual({ event: "files", data: { type: "files" } });
    await stream.close();
  });

  it("tails a stage log as readable lines", async () => {
    const t = setup();
    writeCard(t.board);
    await t.runFake();
    const stream = sse(await t.get("/api/cards/7/log?stage=research"));
    const first = await stream.next();
    expect(first.event).toBe("lines");
    expect(first.data).toEqual([
      expect.objectContaining({ kind: "stage", text: "research · claude-sonnet-5-5" }),
      expect.objectContaining({ kind: "text", text: "Fake research stage: reading the card." }),
      expect.objectContaining({ kind: "tool", text: "Read PROGRESS.md" }),
      expect.objectContaining({ kind: "text", text: "Writing the answer." }),
      expect.objectContaining({ kind: "tool", text: "returning answer" }),
      expect.objectContaining({ kind: "result", text: "completed · 1 turn · $0.00" }),
    ]);
    expect((await stream.next()).event).toBe("ready");
    const log = join(t.board.runDir("0007"), "logs", "research.jsonl");
    const msg = { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", name: "WebFetch", input: { url: "https://qdrant.tech" } }] } };
    appendFileSync(log, `${JSON.stringify({ ts: "t", attempt: 1, msg })}\n`);
    t.watcher.emit("log", "0007", "research");
    expect(await stream.next()).toEqual({ event: "lines", data: [{ ts: "t", kind: "tool", text: "WebFetch https://qdrant.tech" }] });
    await stream.close();
    expect((await t.get("/api/cards/7/log?stage=../x")).status).toBe(400);
  });
});

describe("static web app", () => {
  it("serves a hint until the board is built", async () => {
    const t = setup({ webRoot: join(tempDir(), "missing") });
    expect(await (await t.get("/")).text()).toContain("npm run build");
  });

  it("serves the built app and its assets, with the SPA fallback", async () => {
    const web = tempDir();
    mkdirSync(join(web, "assets"));
    writeFileSync(join(web, "index.html"), "<!doctype html><title>Tequio</title><div id=root></div>");
    writeFileSync(join(web, "assets", "app.js"), "console.log(1)");
    const t = setup({ webRoot: web });
    const page = await t.get("/");
    expect(await page.text()).toContain("<div id=root>");
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect(await (await t.get("/cards/0007")).text()).toContain("<div id=root>");
    const js = await t.get("/assets/app.js");
    expect(js.headers.get("content-type")).toMatch(/javascript/);
    expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await js.text()).toBe("console.log(1)");
    expect((await t.get("/api/nope")).status).toBe(404);
  });
});

describe("BoardWatcher", () => {
  const watchers: BoardWatcher[] = [];
  afterEach(async () => {
    await Promise.all(watchers.splice(0).map((w) => w.close()));
  });

  it("reports card edits, run files, logs and locks within a second", async () => {
    const board = tempBoard();
    const path = writeCard(board);
    const watcher = new BoardWatcher(board, 20);
    watchers.push(watcher);
    const events: string[] = [];
    watcher.on("card", (id) => events.push(`card ${id}`));
    watcher.on("run", (id, file) => events.push(`run ${id} ${file}`));
    watcher.on("log", (id, stage) => events.push(`log ${id} ${stage}`));
    await watcher.start();
    await new Promise((r) => setTimeout(r, 200)); // let the OS watch settle; the rescan covers this gap in real use

    writeFileSync(path, readFileSync(path, "utf8").replace("Pick a vector DB", "Pick a vector database"));
    await vi.waitFor(() => expect(events).toContain("card 0007"), { timeout: 1000 });

    const runDir = board.runDir("0007");
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(join(runDir, "PROGRESS.md"), "# Progress\n");
    writeFileSync(join(runDir, "logs", "plan.jsonl"), "{}\n");
    writeFileSync(join(runDir, ".lock"), "1");
    mkdirSync(join(board.runsDir, "0007.reset-2026"), { recursive: true });
    writeFileSync(join(board.runsDir, "0007.reset-2026", "PROGRESS.md"), "old");
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining(["run 0007 PROGRESS.md", "log 0007 plan"])), { timeout: 1000 });
    await vi.waitFor(() => expect(events.filter((e) => e === "card 0007").length).toBeGreaterThanOrEqual(2), { timeout: 1000 });
    expect(events.some((e) => e.includes("reset"))).toBe(false);
  });
});

describe("BoardWatcher rescan", () => {
  it("reports card changes even when no file event arrives", async () => {
    const board = tempBoard();
    const path = writeCard(board);
    const watcher = new BoardWatcher(board, 10, { rescanMs: 30, fileEvents: false });
    const events: string[] = [];
    watcher.on("card", (id) => events.push(id));
    await watcher.start();
    try {
      await new Promise((r) => setTimeout(r, 80));
      expect(events).toEqual([]);
      writeFileSync(path, `${readFileSync(path, "utf8")}\nMore context.\n`);
      await vi.waitFor(() => expect(events).toEqual(["0007"]), { timeout: 1000 });
      writeCard(board, PRD_CARD.replace("id: 0007", 'id: "0008"'), "0008-other.card.md");
      await vi.waitFor(() => expect(events).toEqual(["0007", "0008"]), { timeout: 1000 });
    } finally {
      await watcher.close();
    }
  });

  it("reports files in cards/ it skips as they come and go", async () => {
    const board = tempBoard();
    writeCard(board);
    const watcher = new BoardWatcher(board, 10, { rescanMs: 30, fileEvents: false });
    let files = 0;
    watcher.on("files", () => files++);
    await watcher.start();
    try {
      const misnamed = join(board.cardsDir, "0008-other.md");
      writeFileSync(misnamed, PRD_CARD);
      await vi.waitFor(() => expect(files).toBe(1), { timeout: 1000 });
      writeFileSync(join(board.cardsDir, ".DS_Store"), "x");
      await new Promise((r) => setTimeout(r, 80));
      expect(files).toBe(1);
      renameSync(misnamed, join(board.cardsDir, "0008-other.card.md"));
      await vi.waitFor(() => expect(files).toBe(2), { timeout: 1000 });
    } finally {
      await watcher.close();
    }
  });
});

describe("JsonlTail", () => {
  it("returns only complete new lines, keeping a half-written line for later", () => {
    const path = join(tempDir(), "x.jsonl");
    writeFileSync(path, '{"a":1}\n{"a":2}\n{"a":');
    const tail = new JsonlTail(path);
    expect(tail.read()).toEqual([{ a: 1 }, { a: 2 }]);
    expect(tail.read()).toEqual([]);
    appendFileSync(path, '3}\nnot json\n{"a":4}\n');
    expect(tail.read()).toEqual([{ a: 3 }, { a: 4 }]);
  });

  it("starts from the last N lines", () => {
    const path = join(tempDir(), "x.jsonl");
    writeFileSync(path, Array.from({ length: 10 }, (_, i) => JSON.stringify({ i })).join("\n") + "\n");
    expect(new JsonlTail(path).read(3)).toEqual([{ i: 7 }, { i: 8 }, { i: 9 }]);
  });
});
