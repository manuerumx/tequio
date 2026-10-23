import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  query,
  type HookCallback,
  type Options,
  type SDKMessage,
  type SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { buildAgentEnv } from "../auth.js";
import { TequioError } from "../types.js";
import { findOutwardAction, type OutwardAction } from "./safety.js";
import type { Capability, Executor, StageRequest, StageResult } from "./types.js";

const CAPABILITY_TOOLS: Record<Capability, string[]> = {
  // Grep and Glob must be listed explicitly; native builds otherwise fall back to Bash find/grep.
  read_files: ["Read", "Glob", "Grep"],
  write_files: ["Write", "Edit"],
  web_search: ["WebSearch"],
  web_fetch: ["WebFetch"],
  bash: ["Bash"],
  browser: [],
};

/** Added by the SDK when outputFormat is set; the agent returns its answer through it. */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

export function toolsFor(capabilities: Capability[]): string[] {
  if (capabilities.includes("browser")) {
    throw new TequioError("Browser stages arrive in Milestone 5 (Claude in Chrome).");
  }
  return [...new Set(capabilities.flatMap((c) => CAPABILITY_TOOLS[c]))];
}

/** Absolute-path permission rule. `//abs/path` anchors at the filesystem root. */
function absRule(tool: string, dir: string): string {
  return `${tool}(/${dir}/**)`;
}

export function allowRulesFor(tools: string[], readDirs: string[], writableDirs: string[]): string[] {
  const rules: string[] = [];
  // Scoped, not bare: a bare "Read" would approve reads anywhere on disk.
  if (tools.includes("Read")) for (const dir of readDirs) rules.push(absRule("Read", dir));
  // Edit(...) rules govern every file-writing tool, Write included.
  if (tools.includes("Write") || tools.includes("Edit")) {
    for (const dir of writableDirs) rules.push(absRule("Edit", dir));
  }
  // Bash is bare: every command runs inside the sandbox, which holds no matter what the command says.
  for (const tool of ["WebSearch", "WebFetch", "Bash"]) if (tools.includes(tool)) rules.push(tool);
  return rules;
}

/** Resolve symlinks for the longest existing prefix of `p`, so links can't escape a root. */
function realish(p: string): string {
  let current = p;
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return p;
    rest.unshift(current.slice(parent.length + 1));
    current = parent;
  }
  return join(realpathSync(current), ...rest);
}

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface ToolPolicy {
  cwd: string;
  tools: string[];
  readRoots: string[];
  writeRoots: string[];
}

/** Why a Bash call is denied; `block` also stops the stage so the person sees it. */
export interface BashDecision {
  deny: string;
  block?: OutwardAction;
}

export function checkBashCall(toolInput: unknown, policy: ToolPolicy): BashDecision | null {
  const input = (typeof toolInput === "object" && toolInput !== null ? toolInput : {}) as Record<string, unknown>;
  // Ignored by the sandbox anyway; deny it with a reason the agent can act on.
  if (input.dangerouslyDisableSandbox === true) {
    return { deny: "The sandbox can't be turned off in Tequio. Run the command without dangerouslyDisableSandbox, or do without it." };
  }
  const action = findOutwardAction(typeof input.command === "string" ? input.command : "", {
    cwd: policy.cwd,
    writeRoots: [policy.cwd, ...policy.writeRoots],
  });
  if (!action) return null;
  return { deny: `Stopped: ${action.reason}. Tequio never runs outward or irreversible actions; the person has been asked.`, block: action };
}

function pathArgs(toolName: string, input: Record<string, unknown>): string[] {
  const keys = ["file_path", "notebook_path", "path"];
  const paths = keys.map((k) => input[k]).filter((v): v is string => typeof v === "string" && v !== "");
  if (toolName === "Glob" && typeof input.pattern === "string") {
    const pattern = input.pattern;
    // Only the part before the first wildcard says where the search can reach.
    const fixed = pattern.split(/[*?[{]/)[0] ?? "";
    if (isAbsolute(pattern) || fixed.includes("..")) paths.push(fixed || "/");
  }
  return paths;
}

/** Returns a reason to deny the call, or null to let the normal permission rules decide. */
export function checkToolCall(toolName: string, toolInput: unknown, policy: ToolPolicy): string | null {
  if (toolName === STRUCTURED_OUTPUT_TOOL) return null;
  if (!policy.tools.includes(toolName)) return `${toolName} is not available in this stage.`;
  const input = (typeof toolInput === "object" && toolInput !== null ? toolInput : {}) as Record<string, unknown>;
  const roots = WRITE_TOOLS.has(toolName) ? policy.writeRoots : READ_TOOLS.has(toolName) ? policy.readRoots : null;
  if (!roots) return null;
  for (const raw of pathArgs(toolName, input)) {
    if (raw.startsWith("~")) return `${toolName} on ${raw} is outside the allowed folders.`;
    const target = realish(resolve(policy.cwd, raw));
    if (!roots.some((root) => isInside(root, target))) {
      const verb = WRITE_TOOLS.has(toolName) ? "Writing" : "Reading";
      return `${verb} ${raw} is not allowed: it is outside ${roots.join(", ") || "any writable folder"}.`;
    }
  }
  return null;
}

/** Denies tools outside the stage, paths outside its folders, and Bash commands on the stop list. */
export function pathGuardHook(policy: ToolPolicy, onBlocked?: (action: OutwardAction) => void): HookCallback {
  const deny = (reason: string) => ({
    hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason },
  });
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const reason = checkToolCall(input.tool_name, input.tool_input, policy);
    if (reason) return deny(reason);
    if (input.tool_name !== "Bash") return {};
    const bash = checkBashCall(input.tool_input, policy);
    if (!bash) return {};
    if (bash.block) {
      onBlocked?.(bash.block);
      return { ...deny(bash.deny), continue: false, stopReason: `Stopped before an outward action: ${bash.block.command}` };
    }
    return deny(bash.deny);
  };
}

export function buildQueryOptions(
  req: StageRequest,
  ctx: {
    env: Record<string, string>;
    abortController: AbortController;
    stderr?: (data: string) => void;
    onBlocked?: (action: OutwardAction) => void;
  },
): Options {
  const workDir = realish(req.workDir);
  const readDirs = [workDir, ...(req.readableDirs ?? []).map(realish)];
  const writableDirs = req.writableDirs.map(realish);
  const tools = toolsFor(req.capabilities);
  if (tools.includes("Bash") && !req.sandbox) throw new TequioError(`The ${req.stage} stage has Bash but no sandbox; refusing to run.`);
  const policy: ToolPolicy = { cwd: workDir, tools, readRoots: readDirs, writeRoots: writableDirs };
  return {
    cwd: workDir,
    model: req.model,
    systemPrompt: req.systemPrompt,
    // `tools` is the exact tool set; `dontAsk` denies anything the allow rules don't cover.
    tools,
    allowedTools: allowRulesFor(tools, readDirs, writableDirs),
    permissionMode: "dontAsk",
    hooks: { PreToolUse: [{ hooks: [pathGuardHook(policy, ctx.onBlocked)] }] },
    ...(tools.includes("Bash") && req.sandbox ? { sandbox: sandboxFor(req.sandbox) } : {}),
    // No user/project/local settings, CLAUDE.md, MCP servers or skills from this machine.
    settingSources: [],
    strictMcpConfig: true,
    skills: [],
    maxTurns: req.limits.maxTurns,
    maxBudgetUsd: req.limits.maxUsd,
    outputFormat: { type: "json_schema", schema: req.outputSchema },
    env: ctx.env,
    abortController: ctx.abortController,
    persistSession: true,
    ...(req.resume ? { resume: req.resume.sessionId } : {}),
    ...(ctx.stderr ? { stderr: ctx.stderr } : {}),
  };
}

/**
 * Shell commands run in the OS sandbox (Seatbelt on macOS). Fail-closed: no
 * sandbox, no session; no way for a command to opt out. Writes go only to the
 * working directory and temp; there is no network beyond binding localhost
 * ports for tests.
 */
export function sandboxFor(paths: { denyRead: string[]; denyWrite: string[] }): NonNullable<Options["sandbox"]> {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    network: { allowedDomains: [], allowLocalBinding: true },
    filesystem: { denyRead: paths.denyRead, denyWrite: paths.denyWrite },
  };
}

export interface RunContext {
  /** Set when the call resumed a session; its last known total is subtracted from the result's. */
  resumed?: { priorCostUsd: number };
  authProblem?: string;
  blocked?: OutwardAction;
  aborted?: boolean;
  thrown?: unknown;
  lastText?: string;
  sessionId?: string;
  stderrTail?: string[];
}

const RESUME_NOT_FOUND = /No conversation found with session ID/i;

/**
 * A resumed call reports the session's whole spend in total_cost_usd, while
 * num_turns covers only this call (both confirmed against the API). If the
 * total is below the last known one, the transcript didn't restore its
 * totals (e.g. after a crash) and the total is this call's own spend.
 */
function spend(total: number, prior: number | undefined): { costUsd: number; sessionCostUsd: number } {
  if (prior === undefined) return { costUsd: total, sessionCostUsd: total };
  return total >= prior ? { costUsd: total - prior, sessionCostUsd: total } : { costUsd: total, sessionCostUsd: prior + total };
}

export function mapResult(result: SDKResultMessage | undefined, ctx: RunContext = {}): StageResult {
  const base = {
    turns: result?.num_turns ?? 0,
    ...spend(result?.total_cost_usd ?? 0, ctx.resumed?.priorCostUsd),
    costReported: true,
    sessionId: result?.session_id ?? ctx.sessionId,
    partialText: ctx.lastText,
  };
  if (ctx.authProblem) return { ...base, outcome: "error", errors: [ctx.authProblem] };
  if (ctx.blocked) return { ...base, outcome: "blocked", blocked: ctx.blocked, errors: [`Stopped before: ${ctx.blocked.command} (${ctx.blocked.reason})`] };
  if (ctx.aborted && !(result?.subtype === "success" && !result.is_error)) {
    return { ...base, outcome: "cancelled", errors: ["Cancelled."] };
  }
  if (ctx.resumed && result?.subtype === "error_during_execution" && result.errors.some((e) => RESUME_NOT_FOUND.test(e))) {
    return { ...base, outcome: "resume_failed", errors: result.errors };
  }
  if (!result) {
    const why = ctx.thrown
      ? `Session failed: ${(ctx.thrown as Error).message ?? String(ctx.thrown)}`
      : "Session ended without a result message.";
    return { ...base, outcome: "error", errors: [why, ...(ctx.stderrTail ?? []).slice(-5)] };
  }
  switch (result.subtype) {
    case "success":
      if (result.is_error) return { ...base, outcome: "error", errors: [result.result || "The session reported an error."] };
      if (result.structured_output === undefined || result.structured_output === null) {
        return { ...base, outcome: "error", errors: ["The session finished without a structured answer."] };
      }
      return { ...base, outcome: "completed", output: result.structured_output, errors: [] };
    case "error_max_turns":
      return { ...base, outcome: "turns_exhausted", errors: result.errors };
    case "error_max_budget_usd":
      return { ...base, outcome: "budget_exhausted", errors: result.errors };
    default:
      return { ...base, outcome: "error", errors: result.errors.length ? result.errors : [result.subtype] };
  }
}

function assistantText(msg: SDKMessage): string | undefined {
  if (msg.type !== "assistant" || msg.parent_tool_use_id) return undefined;
  const text = msg.message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
  return text || undefined;
}

export class ClaudeExecutor implements Executor {
  readonly name = "claude" as const;
  readonly supportsResume = true;

  constructor(
    private readonly opts: {
      apiKey: string;
      agentConfigDir: string;
      /** Injected in tests; defaults to the Agent SDK's query(). */
      queryFn?: typeof query;
      parentEnv?: NodeJS.ProcessEnv;
    },
  ) {
    if (!opts.apiKey) throw new TequioError("ClaudeExecutor needs an API key.");
  }

  async runStage(req: StageRequest): Promise<StageResult> {
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    if (req.signal.aborted) abortController.abort();
    req.signal.addEventListener("abort", onAbort, { once: true });

    const ctx: RunContext = { stderrTail: [], ...(req.resume ? { resumed: { priorCostUsd: req.resume.priorCostUsd } } : {}) };
    const options = buildQueryOptions(req, {
      env: buildAgentEnv({
        apiKey: this.opts.apiKey,
        agentConfigDir: this.opts.agentConfigDir,
        parentEnv: this.opts.parentEnv,
      }),
      abortController,
      stderr: (data) => {
        ctx.stderrTail!.push(...data.split("\n").filter(Boolean));
        ctx.stderrTail!.splice(0, Math.max(0, ctx.stderrTail!.length - 20));
      },
      onBlocked: (action) => {
        ctx.blocked ??= action;
      },
    });

    let result: SDKResultMessage | undefined;
    const q = (this.opts.queryFn ?? query)({ prompt: req.resume?.message ?? req.prompt, options });
    try {
      for await (const msg of q) {
        req.onEvent(msg);
        if (msg.type === "system" && msg.subtype === "init") {
          ctx.sessionId = msg.session_id;
          req.onSession?.(msg.session_id);
          if (msg.apiKeySource !== "ANTHROPIC_API_KEY") {
            ctx.authProblem = `Refusing to run: the session authenticated with "${msg.apiKeySource}", not the Tequio API key.`;
            abortController.abort();
            break;
          }
        } else if (msg.type === "result") {
          result = msg;
        } else if (ctx.blocked && msg.type === "assistant") {
          // The hook asked the session to stop; if it carries on anyway, stop it here.
          abortController.abort();
          break;
        } else {
          ctx.lastText = assistantText(msg) ?? ctx.lastText;
        }
      }
    } catch (err) {
      // A single-shot query() throws after yielding an error result; keep that result.
      ctx.thrown = err;
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      if (!result) q.close?.();
    }
    ctx.aborted = req.signal.aborted;
    return mapResult(result, ctx);
  }
}
