/**
 * The OpenCode executor (Milestone 6 experiment): runs a read-only stage on a
 * free OpenCode model. Each stage gets a private `opencode serve` from the
 * pinned opencode-ai package, isolated from your own OpenCode setup, and is
 * driven through the pinned SDK with the same structured answer as Claude.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import { passthroughEnv } from "../auth.js";
import { TequioError } from "../types.js";
import { descendants, orphansIn, processesWithEnv, stopProcesses } from "./processes.js";
import type { Stage } from "../types.js";
import { findOutwardAction, type OutwardAction } from "./safety.js";
import type { Capability, Executor, StageRequest, StageResult } from "./types.js";

/**
 * What OpenCode stages may do: read, search and fetch everywhere; write their
 * folder and use the shell in Implement only. Never the browser.
 */
const OPENCODE_CAPABILITIES: Capability[] = ["read_files", "web_search", "web_fetch", "write_files", "bash"];

/** The agent Tequio defines for each stage. */
export const OPENCODE_AGENT = "tequio";

export function opencodeCapabilityProblem(stage: Stage, capabilities: Capability[]): string | null {
  const extra = capabilities.filter((c) => !OPENCODE_CAPABILITIES.includes(c));
  if (extra.length) return `OpenCode can't run stages that use the browser; this one also needs ${extra.join(", ")}.`;
  if (stage !== "implement" && (capabilities.includes("bash") || capabilities.includes("write_files"))) {
    return `OpenCode writes and runs shell commands only in Implement; ${stage} here needs ${capabilities.includes("bash") ? "the shell" : "to write"}.`;
  }
  return null;
}

/**
 * Everything denied except what the stage needs. The catch-all would also
 * remove OpenCode's StructuredOutput tool, the only way to return the stage's
 * answer, so it is allowed by name (the spike found it missing otherwise).
 * Edits stay inside the stage's folder (external_directory). Shell commands
 * are asked, and Tequio answers each one with its stop list.
 */
export function opencodePermission(capabilities: Capability[]): Record<string, "allow" | "deny" | "ask"> {
  const has = (c: Capability) => capabilities.includes(c);
  return {
    "*": "deny",
    read: has("read_files") ? "allow" : "deny",
    glob: has("read_files") ? "allow" : "deny",
    grep: has("read_files") ? "allow" : "deny",
    list: has("read_files") ? "allow" : "deny",
    webfetch: has("web_fetch") ? "allow" : "deny",
    websearch: has("web_search") ? "allow" : "deny",
    external_directory: "deny",
    edit: has("write_files") ? "allow" : "deny",
    bash: has("bash") ? "ask" : "deny",
    task: "deny",
    doom_loop: "deny",
    StructuredOutput: "allow",
    structuredoutput: "allow",
    structured_output: "allow",
  };
}

/** OPENCODE_CONFIG_CONTENT for one stage: only the free provider, nothing shared, one agent. */
export function opencodeConfig(opts: { systemPrompt: string; steps: number; capabilities: Capability[] }): Record<string, unknown> {
  const permission = opencodePermission(opts.capabilities);
  return {
    enabled_providers: ["opencode"],
    share: "disabled",
    autoupdate: false,
    snapshot: false,
    plugin: [],
    mcp: {},
    permission,
    agent: {
      [OPENCODE_AGENT]: { mode: "primary", prompt: opts.systemPrompt, steps: Math.max(1, opts.steps), permission },
    },
  };
}

/**
 * The server's environment: PATH, HOME and the locale, no keys; every
 * OpenCode config, data, state and cache folder under `root`; and OpenCode's
 * own switches for Claude Code's CLAUDE.md, skills, plugins and updates off.
 */
export function opencodeServerEnv(opts: { root: string; password: string; config: Record<string, unknown>; stageRun?: string }): Record<string, string> {
  return {
    ...passthroughEnv(),
    XDG_CONFIG_HOME: join(opts.root, "config"),
    XDG_DATA_HOME: join(opts.root, "data"),
    XDG_STATE_HOME: join(opts.root, "state"),
    XDG_CACHE_HOME: join(opts.root, "cache"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    OPENCODE_DISABLE_EMBEDDED_WEB_UI: "1",
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: opts.password,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(opts.config),
    // Inherited by every shell command the stage runs, so leftovers can be found and stopped.
    ...(opts.stageRun ? { TEQUIO_STAGE_RUN: opts.stageRun } : {}),
  };
}

/** The platform binary of the pinned opencode-ai package (not whatever `opencode` is on PATH). */
export function opencodeBinary(): string {
  const pkg = `opencode-${process.platform}-${process.arch}`;
  try {
    return join(dirname(createRequire(import.meta.url).resolve(`${pkg}/package.json`)), "bin", "opencode");
  } catch {
    throw new TequioError(`OpenCode isn't installed for this machine (${pkg}). Run npm install in the Tequio folder.`);
  }
}

export interface OpencodeServer {
  url: string;
  close(): Promise<void>;
}

/** A free localhost port. (`opencode serve --port 0` falls back to its default, 4096, so Tequio picks one.) */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** Start `opencode serve` on a free localhost port and wait until it listens. */
export async function startOpencodeServer(opts: { binary: string; env: Record<string, string>; cwd: string; timeoutMs?: number }): Promise<OpencodeServer> {
  const port = await freePort();
  return new Promise((resolve, reject) => {
    const proc = spawn(opts.binary, ["serve", "--pure", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const close = async () => {
      const pids = proc.pid ? [...descendants(proc.pid), proc.pid] : [];
      await stopProcesses(pids, 3000);
    };
    const timer = setTimeout(() => {
      void close();
      reject(new TequioError(`OpenCode didn't start within ${(opts.timeoutMs ?? 30_000) / 1000} s. ${output.trim().slice(-300)}`));
    }, opts.timeoutMs ?? 30_000);
    const onData = (d: Buffer) => {
      output += d.toString("utf8");
      const m = new RegExp(`listening on (http://127\\.0\\.0\\.1:${port})\\b`).exec(output);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1]!, close });
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(new TequioError(`OpenCode couldn't start: ${err.message}`));
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new TequioError(`OpenCode exited before it was ready (code ${code}). ${output.trim().slice(-300)}`));
    });
  });
}

/** The few SDK calls the executor makes; the tests provide a scripted one. */
type Reply<T> = Promise<{ data?: T; error?: unknown; response?: { status: number } }>;
interface AssistantInfo {
  structured?: unknown;
  error?: { name: string; data?: { message?: string } };
  finish?: string;
  cost?: number;
}
export interface OpencodeClient {
  config: { providers(): Reply<{ providers: { id: string; models: Record<string, { id: string; cost: { input: number; output: number } }> }[] }> };
  session: {
    create(p: { title: string }): Reply<{ id: string }>;
    get(p: { sessionID: string }): Reply<{ id: string }>;
    prompt(p: {
      sessionID: string;
      model: { providerID: string; modelID: string };
      agent: string;
      format: { type: "json_schema"; schema: Record<string, unknown>; retryCount: number };
      parts: { type: "text"; text: string }[];
    }): Reply<{ info: AssistantInfo; parts: unknown[] }>;
    abort(p: { sessionID: string }): Reply<boolean>;
  };
  event: { subscribe(): Promise<{ stream: AsyncIterable<OpencodeEvent> }> };
  permission: { reply(p: { requestID: string; reply: "once" | "reject"; message?: string }): Reply<boolean> };
}
export interface OpencodeEvent {
  type: string;
  properties?: Record<string, unknown>;
}

const NOISE = new Set(["message.part.delta", "server.heartbeat", "server.connected", "plugin.added", "catalog.updated", "reference.updated", "integration.updated", "session.diff"]);

function sessionOf(e: OpencodeEvent): string | undefined {
  const p = e.properties ?? {};
  const nested = (k: string) => (p[k] as { sessionID?: string } | undefined)?.sessionID;
  return (p.sessionID as string | undefined) ?? nested("part") ?? nested("info");
}

const FINISH_PROMPT = "Stop using other tools. Return your final answer now through the structured output tool, based on what you have found.";

export class OpencodeExecutor implements Executor {
  readonly name = "opencode" as const;
  readonly supportsResume = true;

  constructor(
    private readonly opts: {
      /** Where the isolated OpenCode config, data and sessions live (.board/opencode). */
      root: string;
      /** opencode.models from config.yaml. */
      /** A list, or a getter for settings that can change while the board runs. */
      allowedModels: string[] | (() => string[]);
      /** Injected in tests. */
      startServer?: (o: { env: Record<string, string>; cwd: string }) => Promise<OpencodeServer>;
      client?: (url: string, directory: string, authorization: string) => OpencodeClient;
      processes?: {
        withEnv: (groups: string[][]) => number[];
        orphansIn: (dirs: string[], withinSeconds: number) => number[];
        stop: (pids: number[]) => Promise<number>;
      };
    },
  ) {}

  async runStage(req: StageRequest): Promise<StageResult> {
    const result = (outcome: StageResult["outcome"], errors: string[], extra: Partial<StageResult> = {}): StageResult => ({
      outcome,
      turns: 0,
      costUsd: 0,
      costReported: true, // free models: recorded as $0, as the PRD says
      errors,
      ...extra,
    });
    const capabilityProblem = opencodeCapabilityProblem(req.stage, req.capabilities);
    if (capabilityProblem) return result("error", [capabilityProblem]);
    // A stage that writes works inside the one folder it may write (a code card's worktree, a
    // research card's work/); earlier outputs are in its prompt. Otherwise it reads its own folder.
    if (req.capabilities.includes("write_files") && req.writableDirs.length !== 1) {
      return result("error", ["OpenCode stages that write need exactly one folder to write in."]);
    }
    const dir = req.capabilities.includes("write_files") ? req.writableDirs[0]! : req.workDir;
    const stageRun = `${req.cardId}.${req.stage}.${req.attempt}.${process.pid}.opencode.${randomBytes(4).toString("hex")}`;
    const startedAt = Date.now();
    const res = await this.runSession(req, dir, stageRun, result);
    // The sandbox-free shell may have left a dev server or the like running; stop it.
    const stopped = await this.stopLeftovers(stageRun, dir, startedAt);
    return stopped ? { ...res, stoppedProcesses: stopped } : res;
  }

  private async runSession(
    req: StageRequest,
    dir: string,
    stageRun: string,
    result: (outcome: StageResult["outcome"], errors: string[], extra?: Partial<StageResult>) => StageResult,
  ): Promise<StageResult> {
    const allowed = typeof this.opts.allowedModels === "function" ? this.opts.allowedModels() : this.opts.allowedModels;
    if (!allowed.includes(req.model)) {
      return result("error", [`${req.model} is not on opencode.models in config.yaml.`]);
    }
    const modelID = req.model.replace(/^opencode\//, "");

    const password = randomBytes(24).toString("base64url");
    const config = opencodeConfig({ systemPrompt: req.systemPrompt, steps: req.limits.maxTurns, capabilities: req.capabilities });
    const env = opencodeServerEnv({ root: this.opts.root, password, config, stageRun });
    for (const dir of ["config", "data", "state", "cache"]) mkdirSync(join(this.opts.root, dir), { recursive: true });
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

    // What the session did during this call, from its events.
    const steps = new Set<string>();
    const tokens = new Map<string, { input: number; output: number }>();
    let lastText: string | undefined;
    let sessionID = req.resume?.sessionId;
    let server: OpencodeServer | undefined;
    let blocked: OutwardAction | undefined;
    let stopEvents = () => {};
    const tally = (extra: Partial<StageResult>) => {
      const sum = [...tokens.values()].reduce((a, t) => ({ input: a.input + t.input, output: a.output + t.output }), { input: 0, output: 0 });
      return { turns: steps.size, tokens: sum, partialText: lastText, sessionId: sessionID, ...extra };
    };

    try {
      server = await (this.opts.startServer ?? ((o) => startOpencodeServer({ binary: opencodeBinary(), ...o })))({ env, cwd: dir });
      const client =
        this.opts.client?.(server.url, dir, authorization) ??
        (createOpencodeClient({ baseUrl: server.url, directory: dir, headers: { Authorization: authorization } }) as unknown as OpencodeClient);

      // Free models come and go: the model must still be offered, and still free.
      const providers = (await client.config.providers()).data?.providers ?? [];
      const model = providers.find((p) => p.id === "opencode")?.models[modelID];
      if (!model) return result("error", [`OpenCode doesn't offer ${req.model} right now.`]);
      if (model.cost.input > 0 || model.cost.output > 0) return result("error", [`${req.model} is no longer free; Tequio only uses free OpenCode models.`]);

      if (sessionID) {
        const existing = await client.session.get({ sessionID });
        if (!existing.data) return result("resume_failed", [`No OpenCode session ${sessionID}.`]);
      } else {
        const created = await client.session.create({ title: `${req.cardId} ${req.stage} (attempt ${req.attempt})` });
        if (!created.data) return result("error", [`OpenCode couldn't create a session: ${JSON.stringify(created.error)}`]);
        sessionID = created.data.id;
      }
      req.onSession?.(sessionID);
      const ownSession = sessionID;

      const subscription = await client.event.subscribe();
      let listening = true;
      stopEvents = () => {
        listening = false;
        void (subscription.stream as AsyncGenerator<OpencodeEvent>).return?.(undefined);
      };
      void (async () => {
        try {
          for await (const e of subscription.stream) {
            if (!listening) break;
            if (NOISE.has(e.type) || sessionOf(e) !== ownSession) continue;
            req.onEvent(e);
            if (e.type === "permission.asked") void this.answerPermission(client, e, dir, (action) => (blocked ??= action), ownSession);
            const part = e.properties?.part as { type?: string; id?: string; text?: string; time?: { end?: number } } | undefined;
            if (part?.type === "step-start" && part.id) steps.add(part.id);
            if (part?.type === "text" && part.time?.end && part.text?.trim()) lastText = part.text;
            const info = e.properties?.info as { id?: string; role?: string; tokens?: { input?: number; output?: number } } | undefined;
            if (e.type === "message.updated" && info?.role === "assistant" && info.id && info.tokens) {
              tokens.set(info.id, { input: info.tokens.input ?? 0, output: info.tokens.output ?? 0 });
            }
          }
        } catch {
          // the stream closes with the server
        }
      })();

      const onAbort = () => void client.session.abort({ sessionID: ownSession });
      if (req.signal.aborted) onAbort();
      req.signal.addEventListener("abort", onAbort, { once: true });
      const ask = (text: string) =>
        client.session.prompt({
          sessionID: ownSession,
          model: { providerID: "opencode", modelID },
          agent: OPENCODE_AGENT,
          format: { type: "json_schema", schema: req.outputSchema, retryCount: 2 },
          parts: [{ type: "text", text }],
        });
      try {
        // The reply can arrive just before the last events are counted.
        const settle = () => new Promise((r) => setTimeout(r, 50));
        let reply = await ask(req.resume?.message ?? req.prompt);
        await settle();
        // Answered in plain text, or ran out of steps (tools stay off until the next message):
        // one short follow-up asks for the structured answer, if the budget allows another turn.
        if (!req.signal.aborted && reply.data && reply.data.info.structured === undefined && reply.data.info.error?.name === "StructuredOutputError" && steps.size < req.limits.maxTurns) {
          reply = await ask(FINISH_PROMPT);
          await settle();
        }
        const info = reply.data?.info;
        const reported = info?.cost ? { reportedCostUsd: info.cost } : {};
        if (blocked) return result("blocked", [`Stopped before: ${blocked.command} (${blocked.reason})`], tally({ blocked, ...reported }));
        if (req.signal.aborted || info?.error?.name === "MessageAbortedError") return result("cancelled", ["Cancelled."], tally(reported));
        if (info?.structured !== undefined) return result("completed", [], tally({ output: info.structured, ...reported }));
        if (steps.size >= req.limits.maxTurns) return result("turns_exhausted", [`Used ${steps.size} of ${req.limits.maxTurns} turns.`], tally(reported));
        const why = info?.error ? `${info.error.name}: ${info.error.data?.message ?? ""}` : `HTTP ${reply.response?.status ?? "?"} ${JSON.stringify(reply.error ?? "")}`;
        return result("error", [`OpenCode (${req.model}): ${why.trim()}`], tally(reported));
      } finally {
        req.signal.removeEventListener("abort", onAbort);
      }
    } catch (err) {
      return result("error", [`OpenCode (${req.model}): ${(err as Error).message}`], tally({}));
    } finally {
      stopEvents();
      await server?.close();
    }
  }

  /**
   * OpenCode asks before each shell command (bash: "ask"); Tequio answers
   * with the same stop list Claude stages use. A safe command runs once; an
   * outward one is refused and the stage stops, so the card waits for the
   * person. Any other question is refused.
   */
  private async answerPermission(
    client: OpencodeClient,
    e: OpencodeEvent,
    dir: string,
    onBlocked: (action: OutwardAction) => void,
    sessionID: string,
  ): Promise<void> {
    const p = (e.properties ?? {}) as { id?: string; permission?: string; patterns?: string[]; metadata?: Record<string, unknown> };
    if (!p.id) return;
    const command = String(p.metadata?.command ?? p.patterns?.[0] ?? "");
    const hit =
      p.permission === "bash"
        ? findOutwardAction(command, { cwd: dir, writeRoots: [dir] })
        : { command: `${p.permission} ${command}`.trim(), reason: `${p.permission} isn't allowed in Tequio stages` };
    if (!hit) {
      await client.permission.reply({ requestID: p.id, reply: "once" });
      return;
    }
    onBlocked(hit);
    await client.permission.reply({ requestID: p.id, reply: "reject", message: `Tequio stopped this: ${hit.reason}. The person has been asked.` });
    await client.session.abort({ sessionID });
  }

  /** Stop what the stage's shell left running: found by its environment marker and by its folder. */
  private async stopLeftovers(stageRun: string, dir: string, startedAt: number): Promise<number> {
    const p = this.opts.processes ?? { withEnv: processesWithEnv, orphansIn, stop: stopProcesses };
    const seconds = Math.ceil((Date.now() - startedAt) / 1000) + 1;
    const pids = new Set([...p.withEnv([[`TEQUIO_STAGE_RUN=${stageRun}`]]), ...p.orphansIn([dir], seconds)]);
    return pids.size ? p.stop([...pids]) : 0;
  }
}
