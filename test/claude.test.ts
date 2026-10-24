import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import {
  allowRulesFor,
  buildQueryOptions,
  checkBashCall,
  checkToolCall,
  ClaudeExecutor,
  mapResult,
  sandboxFor,
  toolsFor,
  type ToolPolicy,
} from "../src/executors/claude.js";
import type { StageRequest } from "../src/executors/types.js";
import { tempDir } from "./helpers.js";

function request(workDir: string, over: Partial<StageRequest> = {}): StageRequest {
  return {
    cardId: "0007",
    stage: "implement",
    attempt: 1,
    workDir,
    writableDirs: [join(workDir, "work")],
    capabilities: ["read_files", "write_files", "web_search", "web_fetch"],
    model: "claude-opus-5-5",
    systemPrompt: "system",
    prompt: "prompt",
    outputSchema: { type: "object" },
    limits: { maxTurns: 12, maxUsd: 1.5 },
    signal: new AbortController().signal,
    onEvent: () => {},
    ...over,
  };
}

const ENV = { PATH: "/usr/bin", HOME: "/Users/x", CLAUDE_CONFIG_DIR: "/b/.claude", ANTHROPIC_API_KEY: "sk-test" };

describe("tool mapping", () => {
  it("maps capabilities to Agent SDK tools", () => {
    expect(toolsFor(["read_files", "web_search"])).toEqual(["Read", "Glob", "Grep", "WebSearch"]);
    expect(toolsFor(["read_files", "write_files", "bash"])).toEqual(["Read", "Glob", "Grep", "Write", "Edit", "Bash"]);
    // Browser tools come from the browser MCP server, not the built-in set.
    expect(toolsFor(["read_files", "browser"])).toEqual(["Read", "Glob", "Grep"]);
  });

  it("scopes file rules to absolute paths instead of approving tools globally", () => {
    const rules = allowRulesFor(["Read", "Glob", "Grep", "Write", "Edit", "WebFetch"], ["/b/runs/0007"], ["/b/runs/0007/work"]);
    expect(rules).toEqual(["Read(//b/runs/0007/**)", "Edit(//b/runs/0007/work/**)", "WebFetch"]);
  });
});

describe("buildQueryOptions", () => {
  it("locks the session down", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "work"));
    const options = buildQueryOptions(request(dir), { env: ENV, abortController: new AbortController() });
    expect(options).toMatchObject({
      cwd: dir,
      model: "claude-opus-5-5",
      systemPrompt: "system",
      tools: ["Read", "Glob", "Grep", "Write", "Edit", "WebSearch", "WebFetch"],
      allowedTools: [`Read(/${dir}/**)`, `Edit(/${dir}/work/**)`, "WebSearch", "WebFetch"],
      permissionMode: "dontAsk",
      settingSources: [],
      strictMcpConfig: true,
      skills: [],
      maxTurns: 12,
      maxBudgetUsd: 1.5,
      outputFormat: { type: "json_schema", schema: { type: "object" } },
      env: ENV,
      persistSession: true,
    });
    expect(options.hooks?.PreToolUse).toHaveLength(1);
    expect(options).not.toHaveProperty("allowDangerouslySkipPermissions");
  });

  it("installs a PreToolUse hook that denies paths outside the run folder", async () => {
    const dir = tempDir();
    const options = buildQueryOptions(request(dir), { env: ENV, abortController: new AbortController() });
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const base = { session_id: "s", transcript_path: "t", cwd: dir, hook_event_name: "PreToolUse" as const, tool_use_id: "u" };
    const denied = await hook({ ...base, tool_name: "Read", tool_input: { file_path: "/etc/passwd" } }, "u", { signal: new AbortController().signal });
    expect(denied).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } });
    const passed = await hook({ ...base, tool_name: "Read", tool_input: { file_path: "research.md" } }, "u", { signal: new AbortController().signal });
    expect(passed).toEqual({});
  });
});

describe("checkToolCall", () => {
  const dir = tempDir();
  const work = join(dir, "work");
  mkdirSync(work);
  writeFileSync(join(dir, "plan.md"), "x");
  const outside = tempDir();
  symlinkSync(outside, join(dir, "escape"));
  const policy: ToolPolicy = { cwd: dir, tools: ["Read", "Glob", "Grep", "Write", "Edit", "WebFetch"], readRoots: [dir], writeRoots: [work] };

  it.each([
    ["Read", { file_path: join(dir, "plan.md") }],
    ["Read", { file_path: "plan.md" }],
    ["Grep", { pattern: "foo" }],
    ["Glob", { pattern: "**/*.md" }],
    ["Write", { file_path: join(work, "notes.md"), content: "" }],
    ["Edit", { file_path: "work/new/deep.md", old_string: "a", new_string: "b" }],
    ["WebFetch", { url: "https://example.com", prompt: "p" }],
    ["StructuredOutput", { anything: true }],
  ])("allows %s %j", (tool, input) => {
    expect(checkToolCall(tool, input, policy)).toBeNull();
  });

  it.each([
    ["Read", { file_path: "/etc/hosts" }, /outside/],
    ["Read", { file_path: "../../secrets" }, /outside/],
    ["Read", { file_path: "~/.ssh/id_rsa" }, /outside/],
    ["Read", { file_path: "escape/file.txt" }, /outside/],
    ["Grep", { pattern: "x", path: "/Users" }, /outside/],
    ["Glob", { pattern: "/Users/**/*.env" }, /outside/],
    ["Glob", { pattern: "../**/*" }, /outside/],
    ["Write", { file_path: join(dir, "result.md"), content: "" }, /not allowed/],
    ["Edit", { file_path: "/tmp/x", old_string: "a", new_string: "b" }, /not allowed/],
    ["Bash", { command: "ls" }, /not available/],
    ["Agent", { prompt: "x" }, /not available/],
  ])("denies %s %j", (tool, input, why) => {
    expect(checkToolCall(tool, input, policy)).toMatch(why);
  });
});

function result(over: Record<string, unknown>): SDKResultMessage {
  return {
    type: "result",
    subtype: "success",
    uuid: "00000000-0000-0000-0000-000000000000",
    session_id: "sess-1",
    duration_ms: 1000,
    duration_api_ms: 900,
    is_error: false,
    num_turns: 7,
    result: "ok",
    stop_reason: "end_turn",
    total_cost_usd: 0.4321,
    usage: {},
    modelUsage: {},
    permission_denials: [],
    structured_output: { status: "done" },
    ...over,
  } as unknown as SDKResultMessage;
}

describe("mapResult", () => {
  it("maps success with structured output", () => {
    expect(mapResult(result({}))).toMatchObject({
      outcome: "completed",
      output: { status: "done" },
      turns: 7,
      costUsd: 0.4321,
      costReported: true,
      sessionId: "sess-1",
      errors: [],
    });
  });

  it("treats success without structured output as an error", () => {
    expect(mapResult(result({ structured_output: undefined }))).toMatchObject({ outcome: "error", errors: [expect.stringMatching(/structured/)] });
  });

  it("treats success flagged is_error as an error", () => {
    expect(mapResult(result({ is_error: true, result: "Credit balance is too low" }))).toMatchObject({
      outcome: "error",
      errors: ["Credit balance is too low"],
    });
  });

  it.each([
    ["error_max_turns", "turns_exhausted"],
    ["error_max_budget_usd", "budget_exhausted"],
    ["error_during_execution", "error"],
    ["error_max_structured_output_retries", "error"],
  ])("maps %s to %s and keeps the spend", (subtype, outcome) => {
    const mapped = mapResult(result({ subtype, errors: ["e"], structured_output: undefined }), { lastText: "partial" });
    expect(mapped).toMatchObject({ outcome, turns: 7, costUsd: 0.4321, partialText: "partial" });
  });

  it("reports a missing result", () => {
    expect(mapResult(undefined, { thrown: new Error("exit 1"), stderrTail: ["boom"] })).toMatchObject({
      outcome: "error",
      turns: 0,
      costUsd: 0,
      errors: ["Session failed: exit 1", "boom"],
    });
    expect(mapResult(undefined, { aborted: true }).errors).toEqual(["Cancelled."]);
  });
});

describe("ClaudeExecutor with a scripted SDK stream", () => {
  const init = (apiKeySource: string) =>
    ({ type: "system", subtype: "init", session_id: "sess-1", apiKeySource, tools: [], model: "m" }) as unknown as SDKMessage;
  const assistant = (text: string) =>
    ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } }) as unknown as SDKMessage;

  function fakeQuery(messages: SDKMessage[], opts: { throwAfter?: boolean } = {}) {
    const calls: { prompt: unknown; options: unknown }[] = [];
    const fn = ((params: { prompt: unknown; options: unknown }) => {
      calls.push(params);
      async function* gen() {
        for (const m of messages) yield m;
        if (opts.throwAfter) throw new Error("Claude Code process exited with code 1");
      }
      return Object.assign(gen(), { close: () => {} });
    }) as unknown as ConstructorParameters<typeof ClaudeExecutor>[0]["queryFn"];
    return { fn, calls };
  }

  function executor(fn: ConstructorParameters<typeof ClaudeExecutor>[0]["queryFn"]) {
    return new ClaudeExecutor({
      apiKey: "sk-test",
      agentConfigDir: "/b/.claude",
      queryFn: fn,
      parentEnv: { PATH: "/usr/bin", HOME: "/Users/x", ANTHROPIC_AUTH_TOKEN: "stray", CLAUDE_CODE_OAUTH_TOKEN: "stray" },
    });
  }

  it("runs a stage, forwards every event and passes a clean env", async () => {
    const dir = tempDir();
    const messages = [init("ANTHROPIC_API_KEY"), assistant("Working"), result({})];
    const { fn, calls } = fakeQuery(messages);
    const events: unknown[] = [];
    const res = await executor(fn).runStage(request(dir, { onEvent: (e) => events.push(e) }));

    expect(res).toMatchObject({ outcome: "completed", turns: 7, costUsd: 0.4321, sessionId: "sess-1" });
    expect(events).toEqual(messages);
    const env = (calls[0]!.options as { env: Record<string, string> }).env;
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/Users/x",
      ANTHROPIC_API_KEY: "sk-test",
      CLAUDE_CONFIG_DIR: "/b/.claude",
      CLAUDE_AGENT_SDK_CLIENT_APP: "tequio/0.1.0",
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      // Inherited by everything the stage starts, so leftovers can be found and stopped.
      TEQUIO_STAGE_RUN: expect.stringMatching(/^0007\.implement\.1\.\d+\.\d+$/),
    });
  });

  it("refuses to continue when the session is not using the Tequio key", async () => {
    const dir = tempDir();
    const { fn } = fakeQuery([init("/login managed key"), assistant("should not get here"), result({})]);
    const res = await executor(fn).runStage(request(dir));
    expect(res.outcome).toBe("error");
    expect(res.errors[0]).toMatch(/authenticated with "\/login managed key"/);
  });

  it("keeps the error result when the SDK throws after yielding it", async () => {
    const dir = tempDir();
    const { fn } = fakeQuery(
      [init("ANTHROPIC_API_KEY"), assistant("half a plan"), result({ subtype: "error_max_budget_usd", errors: [], structured_output: undefined })],
      { throwAfter: true },
    );
    const res = await executor(fn).runStage(request(dir));
    expect(res).toMatchObject({ outcome: "budget_exhausted", costUsd: 0.4321, partialText: "half a plan" });
  });
});

describe("ClaudeExecutor resume", () => {
  const init = (sessionId = "sess-1") =>
    ({ type: "system", subtype: "init", session_id: sessionId, apiKeySource: "ANTHROPIC_API_KEY", tools: [], model: "m" }) as unknown as SDKMessage;

  function scripted(messages: SDKMessage[]) {
    const calls: { prompt: unknown; options: Record<string, unknown> }[] = [];
    const fn = ((params: { prompt: unknown; options: Record<string, unknown> }) => {
      calls.push(params);
      async function* gen() {
        for (const m of messages) yield m;
      }
      return Object.assign(gen(), { close: () => {} });
    }) as unknown as ConstructorParameters<typeof ClaudeExecutor>[0]["queryFn"];
    return { calls, executor: new ClaudeExecutor({ apiKey: "sk-test", agentConfigDir: "/b/.claude", queryFn: fn, parentEnv: {} }) };
  }

  it("passes the session id and sends the message as the prompt", async () => {
    const { calls, executor } = scripted([init(), result({ total_cost_usd: 0.5 })]);
    const sessions: string[] = [];
    const res = await executor.runStage(
      request(tempDir(), { resume: { sessionId: "sess-1", message: "Answer: eu", priorCostUsd: 0.3 }, onSession: (s) => sessions.push(s) }),
    );
    expect(calls[0]!.prompt).toBe("Answer: eu");
    expect(calls[0]!.options.resume).toBe("sess-1");
    expect(sessions).toEqual(["sess-1"]);
    // total_cost_usd is cumulative on resume; num_turns is per call (both confirmed against the API).
    expect(res).toMatchObject({ outcome: "completed", costUsd: 0.2, sessionCostUsd: 0.5, turns: 7 });
    expect(res.costUsd).toBeCloseTo(0.2, 10);
  });

  it("treats a total below the known one as this call's own spend", () => {
    expect(mapResult(result({ total_cost_usd: 0.1 }), { resumed: { priorCostUsd: 0.4 } })).toMatchObject({
      costUsd: 0.1,
      sessionCostUsd: 0.5,
    });
  });

  it("reports a missing session as resume_failed", () => {
    const missing = result({
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 0,
      total_cost_usd: 0,
      errors: ["No conversation found with session ID: 00000000-0000-4000-8000-000000000000"],
      structured_output: undefined,
    });
    expect(mapResult(missing, { resumed: { priorCostUsd: 0 } }).outcome).toBe("resume_failed");
    expect(mapResult(missing).outcome).toBe("error");
  });

  it("reports an aborted run as cancelled, keeping its spend", () => {
    const res = mapResult(result({ subtype: "error_during_execution", errors: ["aborted"], structured_output: undefined }), { aborted: true });
    expect(res).toMatchObject({ outcome: "cancelled", costUsd: 0.4321 });
    expect(mapResult(result({}), { aborted: true }).outcome).toBe("completed");
  });
});

describe("code stages", () => {
  const sandbox = { denyRead: ["/Users/x/.ssh", "/b/.claude"], denyWrite: ["/repo/.git/refs", "/repo/.git/packed-refs"] };
  const codeRequest = (worktree: string, runDir: string, over: Partial<StageRequest> = {}) =>
    request(worktree, {
      readableDirs: [runDir],
      writableDirs: [worktree],
      capabilities: ["read_files", "write_files", "bash"],
      sandbox,
      ...over,
    });
  const hookBase = (cwd: string) => ({ session_id: "s", transcript_path: "t", cwd, hook_event_name: "PreToolUse" as const, tool_use_id: "u" });
  const signal = { signal: new AbortController().signal };

  it("runs Bash in a fail-closed sandbox with no network", () => {
    const worktree = tempDir();
    const runDir = tempDir();
    const options = buildQueryOptions(codeRequest(worktree, runDir), { env: ENV, abortController: new AbortController() });
    expect(options.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [], allowLocalBinding: true },
      filesystem: sandbox,
    });
    expect(options.sandbox).toEqual(sandboxFor(sandbox));
    expect(options).toMatchObject({
      cwd: worktree,
      tools: ["Read", "Glob", "Grep", "Write", "Edit", "Bash"],
      allowedTools: [`Read(/${worktree}/**)`, `Read(/${runDir}/**)`, `Edit(/${worktree}/**)`, "Bash"],
      permissionMode: "dontAsk",
      settingSources: [],
    });
  });

  it("refuses Bash without a sandbox, and adds none without Bash", () => {
    const dir = tempDir();
    expect(() =>
      buildQueryOptions(request(dir, { capabilities: ["read_files", "bash"] }), { env: ENV, abortController: new AbortController() }),
    ).toThrow(/Bash but no sandbox/);
    expect(buildQueryOptions(request(dir), { env: ENV, abortController: new AbortController() })).not.toHaveProperty("sandbox");
  });

  it("lets file tools read the run folder but write only the worktree", async () => {
    const worktree = tempDir();
    const runDir = tempDir();
    const options = buildQueryOptions(codeRequest(worktree, runDir), { env: ENV, abortController: new AbortController() });
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const call = (tool_name: string, tool_input: Record<string, unknown>) => hook({ ...hookBase(worktree), tool_name, tool_input }, "u", signal);
    expect(await call("Read", { file_path: join(runDir, "plan.md") })).toEqual({});
    expect(await call("Write", { file_path: join(worktree, "src/a.ts"), content: "x" })).toEqual({});
    expect(await call("Write", { file_path: join(runDir, "result.md"), content: "x" })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it("stops the stage on a stop-list command and lets ordinary ones through", async () => {
    const worktree = tempDir();
    const blocked: unknown[] = [];
    const options = buildQueryOptions(codeRequest(worktree, tempDir()), {
      env: ENV,
      abortController: new AbortController(),
      onBlocked: (a) => blocked.push(a),
    });
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const bash = (tool_input: Record<string, unknown>) => hook({ ...hookBase(worktree), tool_name: "Bash", tool_input }, "u", signal);
    expect(await bash({ command: "npm test" })).toEqual({});
    expect(await bash({ command: "git push origin HEAD" })).toMatchObject({
      continue: false,
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(blocked).toEqual([{ command: "git push origin HEAD", reason: "git push sends commits to a remote" }]);
  });

  it("denies dangerouslyDisableSandbox without stopping the card", () => {
    const policy: ToolPolicy = { cwd: "/w", tools: ["Bash"], readRoots: ["/w"], writeRoots: ["/w"] };
    expect(checkBashCall({ command: "npm test", dangerouslyDisableSandbox: true }, policy)).toEqual({
      deny: expect.stringMatching(/sandbox can't be turned off/),
    });
  });

  it("reports a stopped command as blocked, with the spend of the call", () => {
    const action = { command: "git push", reason: "git push sends commits to a remote" };
    expect(mapResult(result({}), { blocked: action })).toMatchObject({ outcome: "blocked", blocked: action, costUsd: 0.4321 });
    expect(mapResult(undefined, { blocked: action }).outcome).toBe("blocked");
  });

  it("ends the session when the hook stopped it, even if the SDK carries on", async () => {
    const worktree = tempDir();
    const init = { type: "system", subtype: "init", session_id: "sess-9", apiKeySource: "ANTHROPIC_API_KEY", tools: [], model: "m" };
    const say = (text: string) => ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } });
    let afterStop = 0;
    let controller: AbortController | undefined;
    const fn = ((params: { options: { abortController: AbortController; hooks: { PreToolUse: { hooks: ((...a: unknown[]) => Promise<unknown>)[] }[] } } }) => {
      controller = params.options.abortController;
      async function* gen() {
        yield init;
        yield say("pushing");
        // What the SDK does before running a tool: ask the PreToolUse hook.
        await params.options.hooks.PreToolUse[0]!.hooks[0]!(
          { ...hookBase(worktree), tool_name: "Bash", tool_input: { command: "git push" } },
          "u",
          signal,
        );
        afterStop++;
        yield say("trying something else");
        afterStop++;
        yield say("should never be read");
      }
      return Object.assign(gen(), { close: () => {} });
    }) as unknown as ConstructorParameters<typeof ClaudeExecutor>[0]["queryFn"];
    const exec = new ClaudeExecutor({ apiKey: "sk-test", agentConfigDir: "/b/.claude", queryFn: fn, parentEnv: {} });
    const res = await exec.runStage(codeRequest(worktree, tempDir()));
    expect(res).toMatchObject({ outcome: "blocked", sessionId: "sess-9", blocked: { command: "git push" } });
    expect(afterStop).toBe(1);
    expect(controller!.signal.aborted).toBe(true);
  });
});
