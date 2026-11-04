import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  allowOnce,
  answer,
  approve,
  cancel,
  move,
  reset,
  retry,
  revise,
  sendBack,
  checkRepo,
  setBudget,
  setGatePlan,
  setRepo,
  setStageExecutor,
  useClaude,
  type ActionContext,
} from "../actions.js";
import type { Board } from "../board.js";
import { listCompares, planCompare, readCompareFile, runCompare } from "../compare.js";
import { openPr, planPr } from "../pr.js";
import { addDrafts, planDrafts } from "../drafts.js";
import { readSettings, updateSettings } from "../settings.js";
import type { Executor } from "../executors/types.js";
import type { ExecutorName } from "../types.js";
import { allowedRepos, boardBaseDir, usesRepo } from "../code.js";
import { readCard, writeCardBody } from "../card.js";
import type { Config } from "../config.js";
import type { ActionName, BoardEvent, BoardResponse, CardView, DraftsPreview, PrPreview, SkippedFile, Stage } from "../shared/api-types.js";
import { describeLogRecord } from "../shared/describe.js";
import { TequioError } from "../types.js";
import { JsonlTail, type BoardWatcher } from "./events.js";
import { security } from "./security.js";
import { cardDetail, cardView, readCardSafe, runFileKind } from "./views.js";

export interface AppOptions {
  board: Board;
  /** Read per request, so edits to config.yaml apply without a restart. */
  config: () => Config;
  token: string;
  port: () => number;
  watcher: BoardWatcher;
  /** Called after any change that may make a card runnable (the dispatcher's schedule). */
  onChange?: () => void;
  /** Built web app (dist/web); a hint page is served when it is missing. */
  webRoot?: string;
  heartbeatMs?: number;
  /** Executors for `compare` runs started from the board. */
  getExecutor?: (name: ExecutorName) => Executor;
  /** The gh binary for pull requests (tests pass a stub). */
  gh?: string;
  /** What's wrong with config.yaml, when a hand edit broke it (the last good settings stay in use). */
  configError?: () => string | null;
}

const CreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().max(200_000).optional(),
  ready: z.boolean().optional(),
  type: z.enum(["research", "code", "browse", "mixed"]).optional(),
  repo: z.string().trim().min(1).max(1000).optional(),
});
const BodySchema = z.object({ body: z.string().max(200_000), baseHash: z.string() });
const MoveSchema = z.object({ to: z.enum(["ready", "backlog"]) });
const TextSchema = z.object({ text: z.string().trim().max(20_000).optional() });
const SettingsSchema = z.object({
  gatePlan: z.boolean().nullable().optional(),
  budget: z.object({ maxTurns: z.number().int().positive().optional(), maxUsd: z.number().positive().optional() }).optional(),
  repo: z.string().trim().min(1).max(1000).optional(),
  /** "claude" or an allowed "opencode/<model>" for the card's Research. */
  researchExecutor: z.string().trim().min(1).max(200).optional(),
  /** "claude" or an allowed "opencode/<model>" for the card's Implement. */
  implementExecutor: z.string().trim().min(1).max(200).optional(),
});
const STAGE_RE = /^(research|plan|implement|verify)$/;

async function json<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new TequioError("The request body is not valid JSON.");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new TequioError(parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return parsed.data;
}

export function createApp(opts: AppOptions): Hono {
  const { board, watcher } = opts;
  const app = new Hono();
  const ctx = (): ActionContext => ({ board, config: opts.config() });
  const view = (id: string) => cardView(board, opts.config(), readCard(board.findCardPath(id)));
  const changed = () => opts.onChange?.();

  app.use("*", security({ token: opts.token, port: opts.port }));

  app.onError((err, c) => {
    if (err instanceof TequioError) {
      const status = /^No card /.test(err.message) ? 404 : /already running|changed on disk/.test(err.message) ? 409 : 400;
      return c.json({ error: err.message }, status);
    }
    console.error(err);
    return c.json({ error: "Internal error; see the server output." }, 500);
  });

  app.get("/api/board", (c) => {
    const config = opts.config();
    const cards: CardView[] = [];
    const skippedFiles: SkippedFile[] = board.skippedCardFiles();
    for (const { path } of board.cardFiles()) {
      try {
        cards.push(cardView(board, config, readCard(path)));
      } catch (err) {
        const message = (err as Error).message;
        skippedFiles.push({ name: basename(path), reason: message.startsWith(`${path}: `) ? message.slice(path.length + 2) : message });
      }
    }
    const repos = allowedRepos(config, boardBaseDir(board)).map((r) => ({ label: r.label, path: r.path, test: r.test }));
    const res: BoardResponse = {
      root: board.root,
      cards,
      vault: config.notes.vault,
      defaultGatePlan: config.gates.plan,
      repos,
      opencodeModels: config.opencode.models,
      configError: opts.configError?.() ?? null,
      skippedFiles,
    };
    return c.json(res);
  });

  app.post("/api/cards", async (c) => {
    const input = await json(c, CreateSchema);
    const type = input.type ?? "research";
    if (usesRepo(type)) {
      if (!input.repo) throw new TequioError(`A ${type} card needs a repo.`);
      checkRepo(ctx(), input.repo);
    } else if (input.repo) {
      throw new TequioError("Only code and mixed cards have a repo.");
    }
    const created = board.createCard(input.title, type, input.ready ? "ready" : "backlog", input.body, input.repo ?? null);
    changed();
    return c.json(view(created.id), 201);
  });

  app.get("/api/cards/:id", (c) => c.json(cardDetail(board, opts.config(), readCard(board.findCardPath(c.req.param("id"))))));

  app.put("/api/cards/:id/body", async (c) => {
    const input = await json(c, BodySchema);
    const path = board.findCardPath(c.req.param("id"));
    const res = writeCardBody(path, input.body, input.baseHash);
    if (!res.ok) {
      return c.json({ error: "The card changed since you opened it. Your edit was not saved; reload to see the new version." }, 409);
    }
    return c.json(cardDetail(board, opts.config(), res.card));
  });

  app.post("/api/cards/:id/move", async (c) => {
    const { to } = await json(c, MoveSchema);
    const message = move(ctx(), c.req.param("id"), to);
    changed();
    return c.json({ message, card: view(c.req.param("id")) });
  });

  app.post("/api/cards/:id/actions/:action", async (c) => {
    const id = c.req.param("id");
    const action = c.req.param("action") as ActionName;
    const { text } = await json(c, TextSchema);
    const need = (what: string) => {
      if (!text) throw new TequioError(`${action} needs ${what}.`);
      return text;
    };
    const handlers: Record<ActionName, () => string> = {
      approve: () => approve(ctx(), id),
      revise: () => revise(ctx(), id, need("the changes you want")),
      answer: () => answer(ctx(), id, need("an answer")),
      allow: () => allowOnce(ctx(), id),
      "send-back": () => sendBack(ctx(), id, need("what to change")),
      retry: () => retry(ctx(), id),
      "use-claude": () => useClaude(ctx(), id),
      cancel: () => cancel(ctx(), id),
      reset: () => reset(ctx(), id).message,
    };
    const handler = handlers[action];
    if (!handler) return c.json({ error: `Unknown action ${action}.` }, 404);
    const message = handler();
    changed();
    return c.json({ message, card: view(id) });
  });

  app.get("/api/settings", (c) => c.json(readSettings(board)));

  const SettingsSaveSchema = z.object({ version: z.string().min(1), values: z.unknown() });
  app.put("/api/settings/:section", async (c) => {
    const { version, values } = await json(c, SettingsSaveSchema);
    const saved = updateSettings(board, c.req.param("section"), values, version);
    changed();
    return c.json({ message: "Saved to config.yaml.", settings: saved });
  });

  // Opening a pull request pushes the branch and calls gh, so the board shows this preview first.
  app.get("/api/cards/:id/pr", (c) => {
    const p = planPr(ctx(), c.req.param("id"));
    const preview: PrPreview = {
      remote: p.remote,
      remoteUrl: p.remoteUrl,
      repo: `${p.github.owner}/${p.github.name}`,
      branch: p.branch,
      base: p.base,
      commits: p.commits,
      title: p.title,
      body: p.body,
      approves: p.approves,
    };
    return c.json(preview);
  });

  app.post("/api/cards/:id/pr", async (c) => {
    const id = c.req.param("id");
    const message = await openPr({ ...ctx(), gh: opts.gh }, id);
    changed();
    return c.json({ message, card: view(id) });
  });

  app.get("/api/cards/:id/drafts", (c) => {
    const { add, ...rest } = planDrafts(ctx(), c.req.param("id"));
    const preview: DraftsPreview = { ...rest, cards: add.map(({ text: _text, ...card }) => card) };
    return c.json(preview);
  });

  app.post("/api/cards/:id/drafts", (c) => {
    const id = c.req.param("id");
    const message = addDrafts(ctx(), id);
    changed();
    return c.json({ message, card: view(id) });
  });

  app.patch("/api/cards/:id/settings", async (c) => {
    const id = c.req.param("id");
    const input = await json(c, SettingsSchema);
    const messages: string[] = [];
    if (input.repo !== undefined) messages.push(setRepo(ctx(), id, input.repo));
    if (input.researchExecutor !== undefined) messages.push(setStageExecutor(ctx(), id, "research", input.researchExecutor));
    if (input.implementExecutor !== undefined) messages.push(setStageExecutor(ctx(), id, "implement", input.implementExecutor));
    if (input.gatePlan !== undefined) messages.push(setGatePlan(ctx(), id, input.gatePlan));
    if (input.budget && (input.budget.maxTurns !== undefined || input.budget.maxUsd !== undefined)) {
      messages.push(setBudget(ctx(), id, { turns: input.budget.maxTurns, usd: input.budget.maxUsd }));
    }
    changed();
    return c.json({ message: messages.join(" ") || "Nothing changed.", card: view(id) });
  });

  app.get("/api/cards/:id/files/:name", (c) => {
    const name = c.req.param("name");
    if (!runFileKind(name)) return c.json({ error: `${name} is not a run file the board can show.` }, 404);
    const { fm } = readCard(board.findCardPath(c.req.param("id")));
    const path = join(board.runDir(fm.id), name);
    if (!existsSync(path)) return c.json({ error: `${name} does not exist yet.` }, 404);
    return c.text(readFileSync(path, "utf8"), 200, { "content-type": "text/markdown; charset=utf-8" });
  });

  // Browser screenshots in the run folder, for images in result.md and verify.md. Only plain PNG/JPEG files there.
  app.get("/api/cards/:id/browser/:name", (c) => {
    const name = c.req.param("name");
    const m = /^[\w.-]+\.(png|jpe?g)$/i.exec(name);
    if (!m || name.startsWith(".")) return c.json({ error: `${name} is not a screenshot the board can show.` }, 404);
    const { fm } = readCard(board.findCardPath(c.req.param("id")));
    const path = join(board.runDir(fm.id), "browser", name);
    if (!existsSync(path) || !lstatSync(path).isFile()) return c.json({ error: `${name} does not exist.` }, 404);
    const type = m[1]!.toLowerCase() === "png" ? "image/png" : "image/jpeg";
    return c.body(readFileSync(path), 200, { "content-type": type, "x-content-type-options": "nosniff" });
  });

  const CompareSchema = z.object({ model: z.string().trim().min(1).max(200).optional() });

  // Compare runs both executors in the background; the board polls the list while one is running.
  app.post("/api/cards/:id/compare", async (c) => {
    if (!opts.getExecutor) return c.json({ error: "Compare isn't available in this server." }, 501);
    const { model } = await json(c, CompareSchema);
    const deps = { board, config: opts.config(), getExecutor: opts.getExecutor };
    const plan = planCompare(deps, c.req.param("id"), { model });
    void runCompare(deps, plan).catch((err: Error) => console.error(`compare ${plan.card.fm.id}: ${err.message}`));
    return c.json({ message: `Comparing Claude and ${plan.model} on card ${plan.card.fm.id}. It takes a few minutes.`, run: plan.dir.split("/").pop() }, 202);
  });

  app.get("/api/cards/:id/compare", (c) => {
    const { fm } = readCard(board.findCardPath(c.req.param("id")));
    return c.json(listCompares(board, fm.id));
  });

  app.get("/api/cards/:id/compare/:run/:file", (c) => {
    const { fm } = readCard(board.findCardPath(c.req.param("id")));
    const text = readCompareFile(board, fm.id, c.req.param("run"), c.req.param("file"));
    if (text === null) return c.json({ error: "No such compare file." }, 404);
    return c.text(text, 200, { "content-type": "text/markdown; charset=utf-8" });
  });

  const heartbeat = opts.heartbeatMs ?? 15_000;

  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const send = (event: BoardEvent) => void stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
      const onCard = (id: string) => {
        const path = board.cardFiles().find((f) => f.id === id)?.path;
        const card = path ? readCardSafe(path) : null;
        send({ type: "card", id, card: card ? cardView(board, opts.config(), card) : null });
      };
      const onRun = (id: string, file: string) => send({ type: "run", id, file });
      const onConfig = () => send({ type: "config" });
      const onFiles = () => send({ type: "files" });
      watcher.on("card", onCard);
      watcher.on("run", onRun);
      watcher.on("config", onConfig);
      watcher.on("files", onFiles);
      await stream.writeSSE({ event: "ready", data: "{}" });
      while (!stream.aborted) {
        await stream.sleep(heartbeat);
        if (!stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
      }
      watcher.off("card", onCard);
      watcher.off("run", onRun);
      watcher.off("config", onConfig);
      watcher.off("files", onFiles);
    }),
  );

  app.get("/api/cards/:id/log", (c) => {
    const stage = c.req.query("stage") ?? "";
    if (!STAGE_RE.test(stage)) return c.json({ error: "stage must be research, plan, implement or verify." }, 400);
    const { fm } = readCard(board.findCardPath(c.req.param("id")));
    const tail = new JsonlTail(join(board.runDir(fm.id), "logs", `${stage}.jsonl`));
    return streamSSE(c, async (stream) => {
      const flush = async () => {
        const lines = tail.read().flatMap(describeLogRecord);
        if (lines.length) await stream.writeSSE({ event: "lines", data: JSON.stringify(lines) });
      };
      const onLog = (id: string, s: Stage) => {
        if (id === fm.id && s === stage) void flush();
      };
      watcher.on("log", onLog);
      await flush();
      await stream.writeSSE({ event: "ready", data: "{}" });
      while (!stream.aborted) {
        await stream.sleep(heartbeat);
        if (!stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
      }
      watcher.off("log", onLog);
    });
  });

  app.all("/api/*", (c) => c.json({ error: "Not found." }, 404));

  const webRoot = opts.webRoot;
  if (webRoot && existsSync(join(webRoot, "index.html"))) {
    app.use("/assets/*", serveStatic({ root: webRoot }));
    // Read per request so a rebuild (new asset hashes) shows without restarting.
    app.get("*", (c) => c.html(readFileSync(join(webRoot, "index.html"), "utf8")));
  } else {
    app.get("*", (c) =>
      c.html(
        "<!doctype html><title>Tequio</title><p>The board isn't built yet. Run <code>npm run build</code>, then restart <code>tequio serve</code>.</p>",
      ),
    );
  }
  return app;
}
