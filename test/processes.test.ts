import { spawn } from "node:child_process";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { ClaudeExecutor } from "../src/executors/claude.js";
import { descendants, elapsedSeconds, orphansIn, processesWithEnv, processTable, stopProcesses } from "../src/executors/processes.js";
import type { StageRequest } from "../src/executors/types.js";
import { processAlive } from "../src/fsutil.js";
import { tempDir } from "./helpers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("process tree", () => {
  it("finds every descendant of a process", () => {
    const table = [
      { pid: 10, ppid: 1 },
      { pid: 11, ppid: 10 },
      { pid: 12, ppid: 11 },
      { pid: 13, ppid: 10 },
      { pid: 20, ppid: 1 },
    ];
    expect(descendants(10, table).sort()).toEqual([11, 12, 13]);
    expect(descendants(20, table)).toEqual([]);
  });

  it("finds processes by their environment, even after they leave the tree", async () => {
    const marker = `TEQUIO_STAGE_RUN=test.${process.pid}.${Date.now()}`;
    // Double-forked, like `(npm start &)`: adopted by launchd right away. (node: macOS hides the
    // environment of its own binaries such as /bin/sleep; orphansIn covers those.)
    spawn("/bin/sh", ["-c", `(${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)" >/dev/null 2>&1 &)`], {
      env: { ...process.env, TEQUIO_STAGE_RUN: marker.split("=")[1] },
    });
    await sleep(300);
    const found = processesWithEnv([[marker]]);
    expect(found).toHaveLength(1);
    expect(processTable().find((p) => p.pid === found[0])?.ppid).toBe(1);
    await stopProcesses(found, 300);
    expect(found.filter(processAlive)).toEqual([]);
  });

  it("finds orphans by the folder they run in", async () => {
    const dir = tempDir();
    const other = tempDir();
    spawn("/bin/sh", ["-c", "(/bin/sleep 30 >/dev/null 2>&1 &)"], { cwd: dir });
    spawn("/bin/sh", ["-c", "(/bin/sleep 31 >/dev/null 2>&1 &)"], { cwd: other });
    await sleep(300);
    const found = orphansIn([dir], 5);
    expect(found).toHaveLength(1);
    expect(orphansIn([dir], 0).length).toBeLessThanOrEqual(1);
    await stopProcesses([...found, ...orphansIn([other], 5)], 300);
    expect(found.filter(processAlive)).toEqual([]);
  });

  it("reads ps elapsed times", () => {
    expect(elapsedSeconds("05")).toBe(5);
    expect(elapsedSeconds("01:05")).toBe(65);
    expect(elapsedSeconds("02:01:05")).toBe(7265);
    expect(elapsedSeconds("3-02:01:05")).toBe(3 * 86400 + 7265);
  });

  it("matches a group only when all of its variables are there", () => {
    const ps = [
      " 101 node serve.mjs PATH=/bin CLAUDE_PID=50 CLAUDE_CODE_SESSION_ID=s1",
      " 102 node other.mjs PATH=/bin CLAUDE_PID=50 CLAUDE_CODE_SESSION_ID=s2",
      " 103 sleep 9 TEQUIO_STAGE_RUN=0007.verify.1.9.1",
      " 104 sleep 9 TEQUIO_STAGE_RUN=0007.verify.1.9.10",
    ].join("\n");
    expect(processesWithEnv([["CLAUDE_PID=50", "CLAUDE_CODE_SESSION_ID=s1"]], () => ps)).toEqual([101]);
    expect(processesWithEnv([["TEQUIO_STAGE_RUN=0007.verify.1.9.1"]], () => ps)).toEqual([103]);
    expect(processesWithEnv([], () => ps)).toEqual([]);
  });

  it("stops processes, killing the ones that ignore SIGTERM", async () => {
    const polite = spawn("sleep", ["30"]);
    const stubborn = spawn("/bin/sh", ["-c", "trap '' TERM; sleep 30 & wait"]);
    await sleep(100);
    const pids = [polite.pid!, stubborn.pid!, ...descendants(stubborn.pid!)];
    expect(await stopProcesses(pids, 300)).toBe(3);
    await sleep(50);
    expect(pids.filter(processAlive)).toEqual([]);
    expect(processTable().some((p) => p.pid === process.pid)).toBe(true);
  });
});

describe("ClaudeExecutor and leftover processes", () => {
  const request = (signal = new AbortController().signal): StageRequest => ({
    cardId: "0007",
    stage: "implement",
    attempt: 1,
    workDir: tempDir(),
    writableDirs: [],
    capabilities: ["read_files"],
    model: "m",
    systemPrompt: "s",
    prompt: "p",
    outputSchema: {},
    limits: { maxTurns: 5, maxUsd: 1 },
    signal,
    onEvent: () => {},
  });
  const init = { type: "system", subtype: "init", session_id: "s1", apiKeySource: "ANTHROPIC_API_KEY", tools: [], model: "m" };
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 3,
    total_cost_usd: 0.1,
    session_id: "s1",
    result: "",
    structured_output: { status: "done" },
    errors: [],
  };

  /**
   * A session like the one that hung: "Claude Code" (a shell here) starts a background
   * "dev server", sends its result and never exits.
   */
  function hangingSession(afterResult: boolean) {
    const servers: number[] = [];
    const fn = ((params: { options: { env: Record<string, string>; cwd: string; spawnClaudeCodeProcess: (o: unknown) => { kill: (s: string) => void }; abortController: AbortController } }) => {
      // Like the SDK: the CLI gets the session's environment. It leaves three "servers", each
      // findable one way only: a child it keeps (the process tree), a double-forked node outside
      // the stage folder (the environment marker), and a double-forked system binary in the stage
      // folder (macOS hides its environment; found by its folder).
      const node = JSON.stringify(process.execPath);
      const cli = params.options.spawnClaudeCodeProcess({
        command: "/bin/sh",
        args: [
          "-c",
          `W="$PWD"; cd / ; /bin/sleep 60 & echo $! ; (${node} -e "setTimeout(() => {}, 61000)" >/dev/null 2>&1 &) ; cd "$W" ; (/bin/sleep 62 >/dev/null 2>&1 &) ; wait`,
        ],
        env: { ...process.env, ...params.options.env },
        cwd: params.options.cwd,
        signal: new AbortController().signal,
      }) as unknown as { stdout: NodeJS.ReadableStream; kill: (s: string) => void };
      cli.stdout.on("data", (d) => servers.push(Number(String(d).trim())));
      async function* gen() {
        yield init as unknown as SDKMessage;
        await sleep(150); // the "server" is up
        if (afterResult) yield result as unknown as SDKMessage;
        await new Promise((_, reject) => params.options.abortController.signal.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return Object.assign(gen(), { close: () => cli.kill("SIGTERM") });
    }) as unknown as ConstructorParameters<typeof ClaudeExecutor>[0]["queryFn"];
    return { fn, servers };
  }

  it("returns as soon as the result arrives and stops what the stage left running", async () => {
    const { fn, servers } = hangingSession(true);
    const exec = new ClaudeExecutor({ apiKey: "sk-test", agentConfigDir: "/b/.claude", queryFn: fn, parentEnv: {} });
    const res = await exec.runStage(request());
    expect(res).toMatchObject({ outcome: "completed", turns: 3, stoppedProcesses: 3 });
    expect(servers).toHaveLength(1);
    expect(processAlive(servers[0]!)).toBe(false);
  });

  it("stops them when a stage is paused or cancelled, too", async () => {
    const { fn, servers } = hangingSession(false);
    const exec = new ClaudeExecutor({ apiKey: "sk-test", agentConfigDir: "/b/.claude", queryFn: fn, parentEnv: {} });
    const pause = new AbortController();
    setTimeout(() => pause.abort(), 300);
    const res = await exec.runStage(request(pause.signal));
    expect(res).toMatchObject({ outcome: "cancelled", stoppedProcesses: 3 });
    expect(processAlive(servers[0]!)).toBe(false);
  });
});
