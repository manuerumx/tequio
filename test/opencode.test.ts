import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { retry, setStageExecutor, useClaude } from "../src/actions.js";
import { readCard } from "../src/card.js";
import { DEFAULT_CONFIG, parseConfig, type Config } from "../src/config.js";
import { FakeExecutor } from "../src/executors/fake.js";
import {
  opencodeBinary,
  opencodeCapabilityProblem,
  opencodeConfig,
  OpencodeExecutor,
  opencodePermission,
  opencodeServerEnv,
  type OpencodeClient,
  type OpencodeEvent,
} from "../src/executors/opencode.js";
import type { Executor, StageRequest } from "../src/executors/types.js";
import { runCard } from "../src/runner.js";
import { describeEvent } from "../src/shared/describe.js";
import { loadState } from "../src/state.js";
import type { ExecutorName } from "../src/types.js";
import { PRD_CARD, tempBoard, tempDir, writeCard } from "./helpers.js";

const MODEL = "opencode/glm-5.3-flash-free";

describe("OpenCode server setup", () => {
  it("allows only reading, searching and the structured answer", () => {
    const research = opencodePermission(["read_files", "web_search", "web_fetch"]);
    expect(research).toMatchObject({
      "*": "deny",
      read: "allow",
      glob: "allow",
      grep: "allow",
      list: "allow",
      webfetch: "allow",
      websearch: "allow",
      external_directory: "deny",
      edit: "deny",
      bash: "deny",
      task: "deny",
      StructuredOutput: "allow",
    });
    const plan = opencodePermission(["read_files"]);
    expect(plan).toMatchObject({ webfetch: "deny", websearch: "deny", read: "allow" });
  });

  it("runs only stages that read and search", () => {
    expect(opencodeCapabilityProblem(["read_files", "web_search", "web_fetch"])).toBeNull();
    expect(opencodeCapabilityProblem(["read_files", "write_files"])).toMatch(/also needs write_files/);
    expect(opencodeCapabilityProblem(["read_files", "browser"])).toMatch(/browser/);
  });

  it("defines one agent with the stage's prompt and turn limit, and only the free provider", () => {
    const config = opencodeConfig({ systemPrompt: "You run RESEARCH.", steps: 17, capabilities: ["read_files"] });
    expect(config).toMatchObject({ enabled_providers: ["opencode"], share: "disabled", autoupdate: false, plugin: [], mcp: {} });
    expect((config.agent as Record<string, unknown>).tequio).toEqual({
      mode: "primary",
      prompt: "You run RESEARCH.",
      steps: 17,
      permission: opencodePermission(["read_files"]),
    });
  });

  it("starts the server with a clean, isolated environment", () => {
    process.env.ANTHROPIC_API_KEY = "sk-must-not-leak";
    process.env.TEQUIO_ANTHROPIC_API_KEY = "sk-must-not-leak";
    try {
      const env = opencodeServerEnv({ root: "/b/opencode", password: "pw", config: { a: 1 } });
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(env).not.toHaveProperty("TEQUIO_ANTHROPIC_API_KEY");
      expect(env).toMatchObject({
        XDG_CONFIG_HOME: "/b/opencode/config",
        XDG_DATA_HOME: "/b/opencode/data",
        XDG_STATE_HOME: "/b/opencode/state",
        XDG_CACHE_HOME: "/b/opencode/cache",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
        OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_SERVER_PASSWORD: "pw",
        OPENCODE_CONFIG_CONTENT: '{"a":1}',
      });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.TEQUIO_ANTHROPIC_API_KEY;
    }
  });

  it("uses the pinned OpenCode binary", () => {
    expect(opencodeBinary()).toMatch(/node_modules\/opencode-[a-z]+-[a-z0-9]+\/bin\/opencode$/);
    expect(existsSync(opencodeBinary())).toBe(true);
  });
});

/* ---------- the executor, against a scripted client ---------- */

type Info = { structured?: unknown; error?: { name: string; data?: { message?: string } }; cost?: number };

function scriptedClient(opts: {
  replies: (Info | ((n: number) => Promise<Info>))[];
  models?: Record<string, { id: string; cost: { input: number; output: number } }>;
  existing?: string[];
  events?: (sessionID: string, call: number) => OpencodeEvent[];
}) {
  const calls = { prompts: [] as { text: string; agent: string; model: unknown; format: unknown }[], aborts: 0, creates: 0, gets: [] as string[] };
  const queue: OpencodeEvent[] = [];
  let wake = () => {};
  const client: OpencodeClient = {
    config: {
      providers: async () => ({
        data: { providers: [{ id: "opencode", models: opts.models ?? { "glm-5.3-flash-free": { id: "glm-5.3-flash-free", cost: { input: 0, output: 0 } } } }] },
      }),
    },
    session: {
      create: async () => {
        calls.creates++;
        return { data: { id: "ses_new" } };
      },
      get: async ({ sessionID }) => {
        calls.gets.push(sessionID);
        return opts.existing?.includes(sessionID) ? { data: { id: sessionID } } : { error: { name: "NotFoundError" }, response: { status: 404 } };
      },
      prompt: async (p) => {
        const n = calls.prompts.push({ text: p.parts[0]!.text, agent: p.agent, model: p.model, format: p.format });
        for (const e of opts.events?.(p.sessionID, n) ?? []) queue.push(e);
        wake();
        const step = opts.replies[Math.min(n - 1, opts.replies.length - 1)]!;
        const info = typeof step === "function" ? await step(n) : step;
        return { data: { info, parts: [] }, response: { status: 200 } };
      },
      abort: async () => {
        calls.aborts++;
        return { data: true };
      },
    },
    event: {
      subscribe: async () => ({
        stream: (async function* () {
          for (;;) {
            while (queue.length) yield queue.shift()!;
            await new Promise<void>((r) => (wake = r));
          }
        })(),
      }),
    },
  };
  return { client, calls };
}

function request(over: Partial<StageRequest> = {}): StageRequest {
  return {
    cardId: "0007",
    stage: "research",
    attempt: 1,
    workDir: tempDir(),
    writableDirs: [],
    capabilities: ["read_files", "web_search", "web_fetch"],
    model: MODEL,
    systemPrompt: "system",
    prompt: "research this",
    outputSchema: { type: "object" },
    limits: { maxTurns: 10, maxUsd: 1 },
    signal: new AbortController().signal,
    onEvent: () => {},
    ...over,
  };
}

const part = (sessionID: string, p: Record<string, unknown>): OpencodeEvent => ({ type: "message.part.updated", properties: { part: { sessionID, ...p } } });
const answer = { status: "done", summary: "s", output_markdown: "# Research" };

function executor(script: ReturnType<typeof scriptedClient>, allowed = [MODEL]) {
  const server = { url: "http://127.0.0.1:1", close: vi.fn(async () => {}) };
  const startServer = vi.fn(async () => server);
  const exec = new OpencodeExecutor({ root: tempDir(), allowedModels: allowed, startServer, client: () => script.client });
  return { exec, startServer, server };
}

describe("OpencodeExecutor", () => {
  it("runs a stage to a structured answer, with its events, turns and tokens", async () => {
    const script = scriptedClient({
      replies: [{ structured: answer, cost: 0 }],
      events: (s) => [
        { type: "server.heartbeat", properties: {} },
        part(s, { type: "step-start", id: "p1" }),
        part(s, { type: "tool", tool: "webfetch", state: { status: "completed", input: { url: "https://example.com" } } }),
        part(s, { type: "step-start", id: "p2" }),
        part("ses_other", { type: "step-start", id: "x" }),
        { type: "message.updated", properties: { info: { id: "m1", sessionID: s, role: "assistant", tokens: { input: 100, output: 20 } } } },
      ],
    });
    const { exec, startServer, server } = executor(script);
    const events: unknown[] = [];
    const sessions: string[] = [];
    const res = await exec.runStage(request({ onEvent: (e) => events.push(e), onSession: (s) => sessions.push(s) }));
    expect(res).toMatchObject({ outcome: "completed", output: answer, turns: 2, costUsd: 0, costReported: true, tokens: { input: 100, output: 20 }, sessionId: "ses_new" });
    expect(sessions).toEqual(["ses_new"]);
    expect(events).toHaveLength(4); // no heartbeat, nothing from other sessions
    expect(script.calls.prompts[0]).toMatchObject({ text: "research this", agent: "tequio", model: { providerID: "opencode", modelID: "glm-5.3-flash-free" } });
    expect(script.calls.prompts[0]!.format).toEqual({ type: "json_schema", schema: { type: "object" }, retryCount: 2 });
    const env = (startServer.mock.calls[0] as unknown as [{ env: Record<string, string> }])[0].env;
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).agent.tequio.steps).toBe(10);
    expect(server.close).toHaveBeenCalled();
  });

  it("refuses models not on the list, priced models, and stages that write", async () => {
    const script = scriptedClient({ replies: [{ structured: answer }] });
    const { exec, startServer } = executor(script);
    expect(await exec.runStage(request({ model: "opencode/big-pickle" }))).toMatchObject({ outcome: "error", errors: [expect.stringMatching(/not on opencode.models/)] });
    expect(await exec.runStage(request({ capabilities: ["read_files", "write_files"] }))).toMatchObject({ outcome: "error" });
    expect(startServer).not.toHaveBeenCalled();

    const priced = executor(scriptedClient({ replies: [{ structured: answer }], models: { "glm-5.3-flash-free": { id: "glm-5.3-flash-free", cost: { input: 0.1, output: 0.3 } } } }));
    expect(await priced.exec.runStage(request())).toMatchObject({ outcome: "error", errors: [expect.stringMatching(/no longer free/)] });
    const gone = executor(scriptedClient({ replies: [{ structured: answer }], models: {} }));
    expect(await gone.exec.runStage(request())).toMatchObject({ outcome: "error", errors: [expect.stringMatching(/doesn't offer/)] });
    expect(gone.server.close).toHaveBeenCalled();
  });

  it("asks once more for the structured answer when the model answered in plain text", async () => {
    const script = scriptedClient({ replies: [{ error: { name: "StructuredOutputError", data: { message: "Model did not produce structured output" } } }, { structured: answer }] });
    const res = await executor(script).exec.runStage(request());
    expect(res.outcome).toBe("completed");
    expect(script.calls.prompts.map((p) => p.text)).toEqual(["research this", expect.stringMatching(/Return your final answer now/)]);
  });

  it("stops at the turn budget instead of asking again", async () => {
    const script = scriptedClient({
      replies: [{ error: { name: "StructuredOutputError" } }],
      events: (s) => [part(s, { type: "step-start", id: "a" }), part(s, { type: "step-start", id: "b" }), part(s, { type: "text", text: "half done", time: { end: 1 } })],
    });
    const res = await executor(script).exec.runStage(request({ limits: { maxTurns: 2, maxUsd: 1 } }));
    expect(res).toMatchObject({ outcome: "turns_exhausted", turns: 2, partialText: "half done" });
    expect(script.calls.prompts).toHaveLength(1);
  });

  it("resumes its own session, and says when it is gone", async () => {
    const script = scriptedClient({ replies: [{ structured: answer }], existing: ["ses_old"] });
    const { exec } = executor(script);
    const res = await exec.runStage(request({ resume: { sessionId: "ses_old", message: "The person answered: EU.", priorCostUsd: 0 } }));
    expect(res).toMatchObject({ outcome: "completed", sessionId: "ses_old" });
    expect(script.calls.creates).toBe(0);
    expect(script.calls.prompts[0]!.text).toBe("The person answered: EU.");
    expect((await exec.runStage(request({ resume: { sessionId: "ses_gone", message: "m", priorCostUsd: 0 } }))).outcome).toBe("resume_failed");
  });

  it("aborts the session when the stage is paused or cancelled", async () => {
    const pause = new AbortController();
    const script = scriptedClient({
      replies: [
        async () => {
          pause.abort();
          await new Promise((r) => setTimeout(r, 10));
          return { error: { name: "MessageAbortedError", data: { message: "Aborted" } } };
        },
      ],
    });
    const res = await executor(script).exec.runStage(request({ signal: pause.signal }));
    expect(res.outcome).toBe("cancelled");
    expect(script.calls.aborts).toBe(1);
  });

  it("reports provider failures as errors", async () => {
    const script = scriptedClient({ replies: [{ error: { name: "APIError", data: { message: "Rate limit exceeded" } } }] });
    expect(await executor(script).exec.runStage(request())).toMatchObject({ outcome: "error", errors: ["OpenCode (opencode/glm-5.3-flash-free): APIError: Rate limit exceeded"] });
  });
});

describe("OpenCode events in logs", () => {
  it("shows finished tool calls, refusals, the answer and text", () => {
    const ev = (p: Record<string, unknown>) => ({ type: "message.part.updated", properties: { part: p } });
    expect(describeEvent(ev({ type: "tool", tool: "webfetch", state: { status: "completed", input: { url: "https://example.com" } } }))).toEqual([{ kind: "tool", text: "webfetch https://example.com" }]);
    expect(describeEvent(ev({ type: "tool", tool: "read", state: { status: "error", input: { filePath: "/etc/hosts" }, error: "rule" } }))).toEqual([{ kind: "warn", text: "read /etc/hosts (refused: rule)" }]);
    expect(describeEvent(ev({ type: "tool", tool: "StructuredOutput", state: { status: "completed", input: {} } }))).toEqual([{ kind: "tool", text: "returning answer" }]);
    expect(describeEvent(ev({ type: "tool", tool: "grep", state: { status: "running", input: {} } }))).toEqual([]);
    expect(describeEvent(ev({ type: "text", text: "Found it.", time: { end: 1 } }), { withText: true })).toEqual([{ kind: "text", text: "Found it." }]);
    expect(describeEvent({ type: "session.error", properties: { error: { name: "APIError", data: { message: "down" } } } })).toEqual([{ kind: "error", text: "APIError: down" }]);
  });
});

/* ---------- on the board ---------- */

const NO_GATE = PRD_CARD.replace("gate_plan: true", "gate_plan: false");
const ON_OPENCODE = NO_GATE.replace("cost_usd: 0", `cost_usd: 0\nstages: { research: { executor: opencode, model: ${MODEL} } }`);

/** A fake that reports itself as OpenCode, so the runner treats its failures the OpenCode way. */
function asOpencode(fake: FakeExecutor): Executor {
  return { name: "opencode", supportsResume: true, runStage: (r) => fake.runStage(r) };
}

function boardSetup(card = ON_OPENCODE) {
  const board = tempBoard();
  writeCard(board, card);
  const opencode = new FakeExecutor({ research: { outcome: "error", errors: ["OpenCode (opencode/glm-5.3-flash-free): APIError: Rate limit exceeded"] } });
  const claude = new FakeExecutor();
  const used: ExecutorName[] = [];
  const config: Config = DEFAULT_CONFIG;
  const getExecutor = (name: ExecutorName) => {
    used.push(name);
    return name === "opencode" ? asOpencode(opencode) : claude;
  };
  const run = () => runCard({ board, config, getExecutor }, "7");
  return { board, opencode, claude, used, run, ctx: { board, config } };
}

describe("OpenCode stages on a card", () => {
  it("wait for the person when OpenCode fails, instead of failing or retrying", async () => {
    const t = boardSetup();
    const first = await t.run();
    expect(first).toMatchObject({ status: "waiting", waitingFor: "executor" });
    expect(first.question).toMatch(/^OpenCode \(opencode\/glm-5.3-flash-free\) couldn't finish research: OpenCode .*Rate limit exceeded Retry it, or run this stage on Claude\.$/);
    expect(t.opencode.requests).toHaveLength(1);
    expect(loadState(t.board.runDir("0007"))!.pending).toMatchObject({ kind: "executor", model: MODEL, step: { stage: "research" } });

    retry(t.ctx, "7");
    expect((await t.run()).waitingFor).toBe("executor");
    expect(t.opencode.requests).toHaveLength(2);
  });

  it("can run the stage on Claude instead", async () => {
    const t = boardSetup();
    await t.run();
    expect(useClaude(t.ctx, "7")).toMatch(/Running research on Claude/);
    expect(readCard(t.board.findCardPath("7")).fm.stages).toEqual({ research: { executor: "claude", model: "claude-sonnet-5-5" } });
    expect((await t.run()).status).toBe("review");
    expect(t.claude.requests.map((r) => r.stage)).toEqual(["research", "plan", "implement", "verify"]);
    expect(t.claude.requests[0]!.resume).toBeUndefined();
  });

  it("lets a card choose OpenCode for Research, and back", () => {
    const t = boardSetup(NO_GATE);
    expect(setStageExecutor(t.ctx, "7", "research", MODEL)).toBe(`Card 0007 research: ${MODEL}.`);
    expect(readCard(t.board.findCardPath("7")).fm.stages).toEqual({ research: { executor: "opencode", model: MODEL } });
    expect(() => setStageExecutor(t.ctx, "7", "research", "opencode/not-allowed")).toThrow(/not on opencode.models/);
    expect(() => setStageExecutor(t.ctx, "7", "implement", MODEL)).toThrow(/can't run Implement/);
    setStageExecutor(t.ctx, "7", "research", "claude");
    expect(readCard(t.board.findCardPath("7")).fm.stages).toBeNull();

    writeCard(t.board, NO_GATE.replace("id: 0007", "id: 0008").replace("type: research", "type: browse"), "0008-b.card.md");
    expect(() => setStageExecutor(t.ctx, "8", "research", MODEL)).toThrow(/browse card: OpenCode only runs stages that read and search/);
  });

  it("refuses OpenCode for Implement and unlisted models in config.yaml", () => {
    expect(() => parseConfig("stages:\n  implement: { executor: opencode, model: opencode/glm-5.3-flash-free }\n")).toThrow(/can't run Implement/);
    expect(() => parseConfig("stages:\n  research: { executor: opencode, model: opencode/paid-model }\n")).toThrow(/not on opencode.models/);
    expect(parseConfig("stages:\n  research: { executor: opencode, model: opencode/big-pickle }\n").stages.research.executor).toBe("opencode");
    expect(() => parseConfig("opencode:\n  models: [glm]\n")).toThrow(/opencode\/<model-id>/);
  });
});

export { join };
