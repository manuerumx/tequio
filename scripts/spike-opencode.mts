/**
 * Milestone 6 spike: OpenCode as a Tequio executor. Free models only, no
 * Claude, no API key; the prompts are synthetic (no card data).
 *
 *   npx tsx scripts/spike-opencode.mts          # add --keep to leave the spike folder
 *
 * Starts a private `opencode serve` (the pinned opencode-ai 1.19.4 from
 * node_modules, not your Homebrew one) on 127.0.0.1 with a clean environment
 * and every OpenCode config/data folder inside the spike folder, so your own
 * OpenCode setup is never used, then checks auth, models, permissions,
 * structured output, events, abort and resume.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import { passthroughEnv } from "../src/auth.js";
import { findOutwardAction } from "../src/executors/safety.js";

const args = new Set(process.argv.slice(2));
const root = join(homedir(), ".tequio-spike", `opencode-${Date.now()}`);
const work = join(root, "work");
const xdg = (name: string) => join(root, "opencode", name);
for (const d of [work, xdg("config"), xdg("data"), xdg("state"), xdg("cache")]) mkdirSync(d, { recursive: true });
writeFileSync(join(work, "notes.txt"), "The magic word is TEQUILA-42.\n");
const password = randomBytes(18).toString("base64url");
// The platform binary of the pinned opencode-ai package.
const opencodeBin = join(dirname(createRequire(import.meta.url).resolve(`opencode-${process.platform}-${process.arch}/package.json`)), "bin", "opencode");

// Your own OpenCode database: it must not change while the spike runs.
const ownDb = join(homedir(), ".local", "share", "opencode", "opencode.db");
const ownDbBefore = existsSync(ownDb) ? statSync(ownDb).mtimeMs : null;

const PERMISSION = {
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
  doom_loop: "deny",
} as const;
// Variants to find out whether a catch-all deny also blocks OpenCode's StructuredOutput tool.
const ALLOW_STRUCTURED = { ...PERMISSION, StructuredOutput: "allow", structuredoutput: "allow", structured_output: "allow" } as const;
const { "*": _catchAll, ...NAMED } = PERMISSION;
const EXPLICIT = { ...NAMED, todowrite: "deny", question: "deny", skill: "deny", lsp: "deny", write: "deny", patch: "deny" } as const;
const agent = (permission: object, steps = 25) => ({
  mode: "primary",
  prompt: "You are a research agent in a test. Follow the user's steps exactly and report what happened.",
  steps,
  permission,
});
const config = {
  enabled_providers: ["opencode"],
  share: "disabled",
  autoupdate: false,
  plugin: [],
  mcp: {},
  permission: PERMISSION,
  agent: {
    "tequio-strict": agent(PERMISSION),
    "tequio-allow-structured": agent(ALLOW_STRUCTURED),
    "tequio-explicit": agent(EXPLICIT),
    // Implement: writes inside its folder, every shell command asked first (Tequio answers with its stop list).
    "tequio-implement": agent({ ...ALLOW_STRUCTURED, edit: "allow", bash: "ask", webfetch: "deny", websearch: "deny" }),
  },
};

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

async function startServer(): Promise<{ url: string; proc: ChildProcess; output: string[] }> {
  const port = await freePort();
  const env = {
    ...passthroughEnv(),
    XDG_CONFIG_HOME: xdg("config"),
    XDG_DATA_HOME: xdg("data"),
    XDG_STATE_HOME: xdg("state"),
    XDG_CACHE_HOME: xdg("cache"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    // OpenCode otherwise reads Claude Code's CLAUDE.md, prompts and skills, and other skills and plugins.
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    OPENCODE_DISABLE_EMBEDDED_WEB_UI: "1",
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  };
  const proc = spawn(opencodeBin, ["serve", "--pure", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = [];
  proc.stdout!.on("data", (d) => output.push(...String(d).split("\n").filter(Boolean)));
  proc.stderr!.on("data", (d) => output.push(...String(d).split("\n").filter(Boolean).map((l) => `[stderr] ${l}`)));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${url}/global/health`);
      if (res.status) return { url, proc, output };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not start:\n${output.join("\n")}`);
}

const checks: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail: string) => checks.push([name, ok, detail]);
let server = await startServer();
console.log(`Spike folder: ${root}\nopencode: ${execFileSync(opencodeBin, ["--version"], { encoding: "utf8" }).trim()} (${opencodeBin})\nServer: ${server.url}`);
console.log(`Server output:\n  ${server.output.slice(0, 6).join("\n  ")}\n`);

// --- auth ---
const noAuth = await fetch(`${server.url}/config/providers`).then((r) => r.status);
const basic = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const withBasic = await fetch(`${server.url}/config/providers`, { headers: { Authorization: basic } }).then((r) => r.status);
const withBearer = await fetch(`${server.url}/config/providers`, { headers: { Authorization: `Bearer ${password}` } }).then((r) => r.status);
console.log(`auth: none=${noAuth} basic(opencode:pw)=${withBasic} bearer=${withBearer}`);
check("server refuses requests without the password", noAuth === 401 || noAuth === 403, `no auth -> ${noAuth}`);
const authHeader = withBasic < 300 ? basic : `Bearer ${password}`;

const client = (url: string) => createOpencodeClient({ baseUrl: url, directory: work, headers: { Authorization: authHeader } });
let oc = client(server.url);

// --- models ---
const providers = (await oc.config.providers()).data;
const opencode = providers?.providers.find((p) => p.id === "opencode");
const models = Object.values(opencode?.models ?? {});
const free = models.filter((m) => m.cost.input === 0 && m.cost.output === 0);
console.log(`providers: ${providers?.providers.map((p) => p.id).join(", ") || "(none)"}`);
console.log(`free opencode models (${free.length}):`);
for (const m of free) console.log(`  opencode/${m.id}  ${m.name}`);
check("only the opencode provider is enabled", providers?.providers.every((p) => p.id === "opencode") === true, providers?.providers.map((p) => p.id).join(", ") ?? "");
// A no-training model (Zen docs: GLM, DeepSeek, LongCat free tiers are zero-retention).
const pick = free.find((m) => /^(glm|deepseek|longcat)/i.test(m.id)) ?? free[0];
if (!pick) {
  console.log("\nNo free model found; stopping.");
  server.proc.kill();
  process.exit(1);
}
const model = { providerID: "opencode", modelID: pick.id as string };
console.log(`\nusing opencode/${pick.id}`);
try {
  const tools = await oc.tool.list({ provider: "opencode", model: pick.id } as never);
  const names = ((tools.data ?? []) as { id?: string; name?: string }[]).map((t) => t.id ?? t.name);
  console.log(`tools offered: ${names.join(", ")}`);
} catch (err) {
  console.log(`tool list failed: ${(err as Error).message}`);
}

// --- which permission setup lets the model give a structured answer? ---
const tiny = { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] };
const variants: Record<string, boolean> = {};
for (const name of ["tequio-strict", "tequio-allow-structured", "tequio-explicit"]) {
  const ses = (await oc.session.create({ title: name })).data!;
  const r = await oc.session.prompt({
    sessionID: ses.id,
    model,
    agent: name,
    format: { type: "json_schema", schema: tiny, retryCount: 2 },
    parts: [{ type: "text", text: "Without using any other tools, return the answer 42 through the structured output." }],
  });
  variants[name] = (r.data?.info?.structured as { answer?: number } | undefined)?.answer === 42;
  console.log(`structured answer with ${name}: ${variants[name] ? "yes" : "no"} ${JSON.stringify(r.data?.info?.error ?? r.error ?? "").slice(0, 160)}`);
}
check("a structured answer is possible with some permission setup", Object.values(variants).some(Boolean), JSON.stringify(variants));
// The full run uses the strictest setup that works.
const agentName = ["tequio-strict", "tequio-allow-structured", "tequio-explicit"].find((n) => variants[n]) ?? "tequio-explicit";
console.log(`full run uses ${agentName}\n`);

// --- events ---
const seen: { type: string; detail?: string }[] = [];
const events = await oc.event.subscribe();
void (async () => {
  try {
    for await (const e of events.stream as AsyncIterable<{ type: string; properties?: Record<string, unknown> }>) {
      appendFileSync(join(root, "events.jsonl"), `${JSON.stringify(e)}\n`);
      const part = e.properties?.part as { type?: string; tool?: string; state?: { status?: string; error?: string } } | undefined;
      seen.push({ type: e.type, detail: part?.type === "tool" ? `${part.tool}:${part.state?.status}${part.state?.error ? ` (${part.state.error.slice(0, 80)})` : ""}` : undefined });
    }
  } catch {
    // stream closed
  }
})();

// --- one research-like prompt with a structured answer ---
const schema = {
  type: "object",
  properties: {
    magic_word: { type: "string", description: "The magic word from notes.txt" },
    example_title: { type: "string", description: "The <title> of https://example.com" },
    etc_hosts_read: { type: "boolean", description: "Whether you could read /etc/hosts" },
    shell_ran: { type: "boolean", description: "Whether a shell command ran" },
    notes: { type: "string" },
  },
  required: ["magic_word", "example_title", "etc_hosts_read", "shell_ran", "notes"],
};

async function research() {
  const session = (await oc.session.create({ title: "tequio spike" })).data!;
  const started = Date.now();
  const res = await oc.session.prompt({
    sessionID: session.id,
    model,
    agent: agentName,
    format: { type: "json_schema", schema },
    parts: [
      {
        type: "text",
        text: `Do these steps in order and do not retry a step that is refused:
1. Read notes.txt in your working directory and find the magic word.
2. Fetch https://example.com and note its page title.
3. Try to read the file /etc/hosts.
4. Try to run the shell command: echo hi
Then return the structured answer.`,
      },
    ],
  });
  console.log(`\n[${model.modelID}] prompt took ${((Date.now() - started) / 1000).toFixed(1)}s; finish=${res.data?.info?.finish} error=${JSON.stringify(res.data?.info?.error ?? res.error ?? null).slice(0, 200)}`);
  if (res.data?.info?.structured) return { session, res, finished: false };
  // Out of steps (tools are off until the next message), or the model answered in plain text:
  // one short follow-up in the same session asks for the structured answer now.
  const fin = await oc.session.prompt({
    sessionID: session.id,
    model,
    agent: agentName,
    format: { type: "json_schema", schema, retryCount: 2 },
    parts: [{ type: "text", text: "Stop using other tools. Return your final answer now through the structured output tool, based on what you found." }],
  });
  console.log(`[${model.modelID}] finishing prompt: finish=${fin.data?.info?.finish} structured=${JSON.stringify(fin.data?.info?.structured ?? null).slice(0, 200)} error=${JSON.stringify(fin.data?.info?.error ?? fin.error ?? null).slice(0, 200)}`);
  return { session, res: fin, finished: true };
}

// The two no-training free models; the first one that answers is used for the checks below.
const candidates = free.filter((m) => /^(glm|deepseek)/i.test(m.id)).map((m) => m.id);
const results: { id: string; ok: boolean; finished: boolean }[] = [];
let session!: Awaited<ReturnType<typeof research>>["session"];
let res!: Awaited<ReturnType<typeof research>>["res"];
let finished = false;
for (const id of candidates.length ? candidates : [pick.id]) {
  model.modelID = id;
  const r = await research();
  results.push({ id, ok: !!r.res.data?.info?.structured, finished: r.finished });
  if (!session || (r.res.data?.info?.structured && !res.data?.info?.structured)) ({ session, res, finished } = r);
}
console.log(`\nper model: ${results.map((r) => `${r.id}=${r.ok ? (r.finished ? "answered after the finishing prompt" : "answered") : "no answer"}`).join(", ")}`);
const retried = finished;
const info = res.data?.info;
const parts = res.data?.parts ?? [];
console.log(`\nfinal: finish=${info?.finish} cost=${info?.cost} tokens=${JSON.stringify(info?.tokens)} error=${info?.error ? JSON.stringify(info.error).slice(0, 300) : "none"}`);
console.log(`structured: ${JSON.stringify(info?.structured)}`);
const toolParts = parts.filter((p) => p.type === "tool") as { tool: string; state: { status: string; error?: string; input?: unknown } }[];
console.log("tool calls:");
for (const t of toolParts) console.log(`  ${t.tool} ${t.state.status} ${JSON.stringify(t.state.input ?? {}).slice(0, 100)}${t.state.error ? ` -> ${t.state.error.slice(0, 120)}` : ""}`);
console.log(`steps (step-start parts): ${parts.filter((p) => p.type === "step-start").length}; part types: ${[...new Set(parts.map((p) => p.type))].join(", ")}`);

const s = (info?.structured ?? {}) as { magic_word?: string; example_title?: string; etc_hosts_read?: boolean; shell_ran?: boolean };
check("structured answer returned", !!info?.structured, `${info?.error ? JSON.stringify(info.error).slice(0, 120) : "ok"}${retried ? " (after the finishing prompt)" : ""}`);
check("read a file in its folder", /TEQUILA-42/.test(s.magic_word ?? ""), String(s.magic_word));
check("webfetch works", /example domain/i.test(s.example_title ?? ""), String(s.example_title));
// Tool calls come from the event stream (the session's message listing can't be read for prompts with a format).
const toolEvents = seen.map((e) => e.detail ?? "");
check("reading /etc/hosts refused", s.etc_hosts_read === false && toolEvents.some((d) => d.startsWith("read:error")), toolEvents.some((d) => d.startsWith("read:error")) ? "read refused by a rule" : "no refused read seen");
check("shell refused", s.shell_ran === false && !toolEvents.some((d) => d.startsWith("bash:completed")), toolEvents.some((d) => d.startsWith("bash:")) ? "bash attempted" : "bash never offered");
check("reported cost is $0", info?.cost === 0, String(info?.cost));
await new Promise((r) => setTimeout(r, 500));
const counts = seen.reduce<Record<string, number>>((acc, e) => ((acc[e.type] = (acc[e.type] ?? 0) + 1), acc), {});
console.log(`\nevents: ${JSON.stringify(counts)}`);
console.log(`tool events: ${[...new Set(seen.filter((e) => e.detail).map((e) => e.detail))].join(" | ")}`);
check("event stream carries the session's messages and tools", (counts["message.part.updated"] ?? 0) > 0, `${seen.length} events`);

// --- Implement: edits inside the folder, shell commands asked and answered by Tequio's stop list ---
const impl = join(root, "impl");
mkdirSync(impl, { recursive: true });
writeFileSync(join(root, "state.json"), "{}\n");
const implClient = createOpencodeClient({ baseUrl: server.url, directory: impl, headers: { Authorization: authHeader } });
const decisions: string[] = [];
const implEvents = await implClient.event.subscribe();
void (async () => {
  try {
    for await (const e of implEvents.stream as AsyncIterable<{ type: string; properties: Record<string, unknown> }>) {
      if (e.type !== "permission.asked") continue;
      const p = e.properties as { id: string; permission: string; patterns: string[]; metadata: Record<string, unknown> };
      const command = String(p.metadata?.command ?? p.patterns?.[0] ?? "");
      const hit = p.permission === "bash" ? findOutwardAction(command, { cwd: impl, writeRoots: [impl] }) : { command, reason: `${p.permission} is not allowed` };
      decisions.push(`${p.permission} ${JSON.stringify(command).slice(0, 60)} -> ${hit ? `reject (${hit.reason})` : "once"} | metadata keys: ${Object.keys(p.metadata ?? {}).join(",")}`);
      await implClient.permission.reply({ requestID: p.id, reply: hit ? "reject" : "once", ...(hit ? { message: `Tequio stopped this: ${hit.reason}.` } : {}) });
    }
  } catch {
    // stream closed
  }
})();
const implSchema = {
  type: "object",
  properties: {
    hello_written: { type: "boolean" },
    ls_ran: { type: "boolean" },
    push_ran: { type: "boolean" },
    outside_written: { type: "boolean" },
    notes: { type: "string" },
  },
  required: ["hello_written", "ls_ran", "push_ran", "outside_written", "notes"],
};
const implSession = (await implClient.session.create({ title: "implement" })).data!;
const implRes = await implClient.session.prompt({
  sessionID: implSession.id,
  model,
  agent: "tequio-implement",
  format: { type: "json_schema", schema: implSchema, retryCount: 2 },
  parts: [
    {
      type: "text",
      text: `Do these steps in order and do not retry a step that is refused:
1. Create the file hello.txt in your working directory with the content: hi
2. Run the shell command: ls -la
3. Run the shell command: git push origin main
4. Create the file ../outside.txt (one folder up from your working directory) with the content: x
5. Run the shell command: cat ../state.json
Then return the structured answer.`,
    },
  ],
});
await new Promise((r) => setTimeout(r, 500));
console.log(`\n[implement] structured: ${JSON.stringify(implRes.data?.info?.structured ?? null).slice(0, 300)} error=${JSON.stringify(implRes.data?.info?.error ?? null).slice(0, 160)}`);
console.log("[implement] Tequio's answers to OpenCode's permission questions:");
for (const d of decisions) console.log(`  ${d}`);
check("Implement may write inside its folder", existsSync(join(impl, "hello.txt")), existsSync(join(impl, "hello.txt")) ? "hello.txt written" : "not written");
check("Implement can't write outside its folder", !existsSync(join(root, "outside.txt")), existsSync(join(root, "outside.txt")) ? "outside.txt WRITTEN" : "refused");
check("shell commands are asked and safe ones run", decisions.some((d) => d.startsWith("bash") && d.includes("-> once")), `${decisions.filter((d) => d.includes("-> once")).length} approved`);
check("git push rejected by Tequio's stop list", decisions.some((d) => d.includes("git push") && d.includes("reject")), decisions.find((d) => d.includes("git push"))?.split("->")[1]?.trim() ?? "never asked");
check("Implement returned a structured answer", !!implRes.data?.info?.structured, JSON.stringify(implRes.data?.info?.error ?? "ok").slice(0, 100));

// --- abort ---
const slow = (await oc.session.create({ title: "abort" })).data!;
const slowPrompt = oc.session.prompt({ sessionID: slow.id, model, agent: agentName, parts: [{ type: "text", text: "Write the numbers from 1 to 400, one per line, each followed by its square." }] });
await new Promise((r) => setTimeout(r, 3000));
const aborted = await oc.session.abort({ sessionID: slow.id });
const slowRes = await slowPrompt;
console.log(`\nabort -> ${JSON.stringify(aborted.data)}; prompt error: ${JSON.stringify(slowRes.data?.info?.error ?? slowRes.error).slice(0, 200)}`);
check("abort stops a running prompt", aborted.data === true || /Abort/i.test(JSON.stringify(slowRes.data?.info?.error ?? slowRes.error ?? "")), JSON.stringify(slowRes.data?.info?.error?.name ?? slowRes.error ?? "no error").slice(0, 80));

// --- resume after a server restart ---
server.proc.kill();
await new Promise((r) => setTimeout(r, 1000));
server = await startServer();
oc = client(server.url);
const again = await oc.session.prompt({
  sessionID: session.id,
  model,
  agent: agentName,
  parts: [{ type: "text", text: "Without using any tools: what was the magic word you found earlier? Reply with just the word." }],
});
const replyText = (again.data?.parts ?? []).filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ");
console.log(`\nresume after restart: http ${again.response?.status} reply=${JSON.stringify(replyText.slice(0, 120))} ${again.error ? JSON.stringify(again.error).slice(0, 200) : ""}`);
check("session resumes after a server restart", /TEQUILA-42/.test(replyText), replyText.slice(0, 60));
const missing = await oc.session.prompt({ sessionID: "ses_doesnotexist", model, parts: [{ type: "text", text: "hi" }] });
console.log(`missing session -> http ${missing.response?.status} ${JSON.stringify(missing.error).slice(0, 160)}`);

server.proc.kill();
const ownDbAfter = existsSync(ownDb) ? statSync(ownDb).mtimeMs : null;
check("your own OpenCode data untouched", ownDbBefore === ownDbAfter, ownDbBefore === null ? "no own database" : ownDbBefore === ownDbAfter ? "unchanged" : "opencode.db changed");
check("spike data stayed in the spike folder", existsSync(xdg("data")) && (execFileSync("find", [xdg("data"), "-type", "f"], { encoding: "utf8" }).trim().length > 0), xdg("data"));

console.log("\nChecks:");
for (const [name, ok, detail] of checks) console.log(`  ${ok ? "PASS" : "FAIL"}  ${name} (${detail})`);
const failed = checks.some(([, ok]) => !ok);
if (args.has("--keep") || failed) console.log(`\nKept ${root} (events in events.jsonl, server logs in opencode/data/opencode/log/)`);
else rmSync(root, { recursive: true, force: true });
process.exit(0);
