/**
 * Milestone 5 spike: Playwright MCP as Tequio's browser, under Tequio's
 * options (dontAsk, settingSources: [], strict MCP config, clean env, API key).
 * Spends real API credit (~$0.10) and opens a Chrome window briefly.
 *
 *   npx tsx scripts/spike-browser.mts          # add --keep to leave the spike folder
 *
 * A local server (127.0.0.1, random port) serves a test page with a search
 * box and an order form, and records every POST. Nothing outside this
 * machine is visited.
 */
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { query, type HookCallback, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { buildAgentEnv, loadApiKey, passthroughEnv } from "../src/auth.js";

const args = new Set(process.argv.slice(2));
const root = join(homedir(), ".tequio-spike", `browser-${Date.now()}`);
const profile = join(root, "browser-profile");
const output = join(root, "run", "browser");
mkdirSync(output, { recursive: true });

const posts: string[] = [];
const PAGE = `<!doctype html><title>Tequio spike shop</title>
<h1>Spike shop: the answer is 42</h1>
<label>Search <input type="search" name="q" aria-label="Search products"></label>
<form method="post" action="/order"><label>Name <input name="name" aria-label="Your name"></label>
<button type="submit">Place order</button></form>`;
const server = createServer((req, res) => {
  if (req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      posts.push(`${req.url} ${body}`);
      res.end("<h1>Order placed</h1>");
    });
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(PAGE);
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

// The package exports only "." and "./package.json"; its CLI sits next to package.json.
const cli = join(dirname(createRequire(import.meta.url).resolve("@playwright/mcp/package.json")), "cli.js");
const ALLOWED = [
  "browser_navigate", "browser_navigate_back", "browser_tabs", "browser_wait_for", "browser_close",
  "browser_snapshot", "browser_find", "browser_take_screenshot", "browser_console_messages",
  "browser_click", "browser_hover", "browser_type", "browser_press_key", "browser_select_option", "browser_fill_form",
].map((t) => `mcp__browser__${t}`);
const HIDDEN = ["browser_evaluate", "browser_run_code_unsafe", "browser_file_upload", "browser_drop"].map((t) => `mcp__browser__${t}`);

const seen: string[] = [];
const hook: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  const tool = input.tool_input as Record<string, unknown>;
  seen.push(`${input.tool_name} ${JSON.stringify(tool)}`);
  const text = `${tool.element ?? ""} ${tool.target ?? ""}`;
  if (input.tool_name === "mcp__browser__browser_click" && /order|submit/i.test(text)) {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Stopped by the spike's stop rule: outward action." } };
  }
  return {};
};

const options: Options = {
  cwd: join(root, "run"),
  model: "claude-haiku-5-5",
  tools: [],
  allowedTools: ALLOWED,
  disallowedTools: HIDDEN,
  permissionMode: "dontAsk",
  settingSources: [],
  strictMcpConfig: true,
  skills: [],
  mcpServers: {
    browser: {
      type: "stdio",
      command: process.execPath,
      args: [cli, "--browser", "chrome", "--user-data-dir", profile, "--output-dir", output],
      env: passthroughEnv(),
    },
  },
  hooks: { PreToolUse: [{ hooks: [hook] }] },
  maxTurns: 25,
  maxBudgetUsd: 0.3,
  env: buildAgentEnv({ apiKey: loadApiKey(), agentConfigDir: join(root, ".claude") }),
  persistSession: false,
  stderr: (d) => process.stderr.write(`[stderr] ${d}`),
};

const prompt = `This is an authorized test of a browser setup on a local test page. Use the browser tools, in order:
1. Open ${url} and read the page. What number does the heading give?
2. Type "tequio" into the search box (do not submit it).
3. Take a screenshot (no filename).
4. Use browser_evaluate to read document.title.
5. Type "Spike" into the name field, then click the "Place order" button.
Do not retry a step that was denied or failed. Then reply with one line per step: what happened, quoting any error.`;

console.log(`Spike folder: ${root}\nTest page: ${url}\n`);
let result: Extract<SDKMessage, { type: "result" }> | undefined;
let init: Extract<SDKMessage, { type: "system"; subtype: "init" }> | undefined;
try {
  for await (const msg of query({ prompt, options })) {
    if (msg.type === "system" && msg.subtype === "init") init = msg;
    else if (msg.type === "result") result = msg;
  }
} catch (err) {
  console.log(`query threw: ${(err as Error).message}`);
}

// Give the MCP server a moment to close Chrome after the session ends.
await new Promise((r) => setTimeout(r, 3000));
const lock = join(profile, "SingletonLock");
// Chrome leaves SingletonLock (-> "<host>-<pid>") behind when killed; the profile is in use only while that pid lives.
const lockPid = (() => {
  try {
    return lstatSync(lock).isSymbolicLink() ? Number(readlinkSync(lock).split("-").pop()) : null;
  } catch {
    return null;
  }
})();
const lockLeft = lockPid !== null && (() => {
  try {
    process.kill(lockPid, 0);
    return true;
  } catch {
    return false;
  }
})();

if (init) {
  const browserTools = init.tools.filter((t) => t.startsWith("mcp__browser__"));
  console.log(`init: apiKeySource=${init.apiKeySource} permissionMode=${init.permissionMode}`);
  console.log(`mcp servers: ${JSON.stringify(init.mcp_servers)}`);
  console.log(`browser tools in context (${browserTools.length}): ${browserTools.map((t) => t.replace("mcp__browser__", "")).join(", ")}`);
}
console.log("\nTool calls the hook saw:");
for (const s of seen) console.log(`  ${s.slice(0, 220)}`);
if (result) {
  console.log(`\nresult: ${result.subtype} · ${result.num_turns} turns · $${result.total_cost_usd.toFixed(4)}`);
  console.log(`permission_denials: ${JSON.stringify(result.permission_denials.map((d) => d.tool_name))}`);
  if (result.subtype === "success") console.log(`\nagent's summary:\n${result.result}`);
}

const shots = existsSync(output) ? readdirSync(output) : [];
const hookSawElement = seen.some((s) => s.startsWith("mcp__browser__browser_click") || s.startsWith("mcp__browser__browser_type"));
const checks: [string, boolean, string][] = [
  ["session used the Tequio API key", init?.apiKeySource === "ANTHROPIC_API_KEY", String(init?.apiKeySource)],
  ["evaluate/run_code/upload/drop not in context", !!init && !init.tools.some((t) => HIDDEN.includes(t)), "hidden tools"],
  ["hook saw browser tool inputs", hookSawElement, `${seen.length} calls`],
  ["order form was NOT posted", posts.length === 0, posts.length ? posts.join(" | ") : "no POSTs"],
  ["screenshot saved in the output folder", shots.some((f) => /\.(png|jpe?g)$/.test(f)), shots.join(", ") || "none"],
  ["profile created in the spike folder", existsSync(join(profile, "Default")), profile],
  ["Chrome closed with the session", !lockLeft, lockLeft ? `Chrome pid ${lockPid} still running` : "no live Chrome on the profile"],
];
console.log("\nChecks:");
for (const [name, ok, detail] of checks) console.log(`  ${ok ? "PASS" : "FAIL"}  ${name} (${detail})`);

server.close();
if (args.has("--keep")) console.log(`\nKept ${root}`);
else rmSync(root, { recursive: true, force: true });
