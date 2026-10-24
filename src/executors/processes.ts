/**
 * Processes a stage leaves behind. An agent can start a dev server or a
 * watcher in the background, and the sandbox stops it from killing anything,
 * so Tequio stops the whole process tree under the stage's Claude Code
 * process when the stage ends. Without this the session never finishes:
 * Claude Code waits for its background tasks.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { processAlive } from "../fsutil.js";

export interface ProcessEntry {
  pid: number;
  ppid: number;
}

export function processTable(): ProcessEntry[] {
  const out = execFileSync("ps", ["-ax", "-o", "pid=,ppid="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((p): p is [number, number] => p.length === 2 && Number.isInteger(p[0]) && Number.isInteger(p[1]))
    .map(([pid, ppid]) => ({ pid, ppid }));
}

/** Every process below `root` (children, their children, ...), not `root` itself. */
export function descendants(root: number, table: ProcessEntry[] = processTable()): number[] {
  const children = new Map<number, number[]>();
  for (const { pid, ppid } of table) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  const found: number[] = [];
  const queue = [...(children.get(root) ?? [])];
  while (queue.length) {
    const pid = queue.shift()!;
    if (found.includes(pid)) continue;
    found.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return found;
}

/**
 * Processes whose environment holds every "NAME=value" of at least one
 * group. A double-forked background process, like `(npm start &)`, is
 * adopted by launchd and leaves the tree, but keeps the environment it
 * inherited: Tequio's TEQUIO_STAGE_RUN, and Claude Code's CLAUDE_PID with
 * the session id.
 */
export function processesWithEnv(groups: string[][], read: () => string = readProcessEnvironments): number[] {
  const usable = groups.filter((g) => g.length > 0);
  if (usable.length === 0) return [];
  const found: number[] = [];
  for (const line of read().split("\n")) {
    const m = /^\s*(\d+)\s/.exec(line);
    if (!m) continue;
    const words = new Set(line.split(/\s+/));
    if (usable.some((group) => group.every((marker) => words.has(marker)))) found.push(Number(m[1]));
  }
  return found.filter((pid) => pid !== process.pid);
}

function readProcessEnvironments(): string {
  // -E adds each process's environment after its command (readable for this user's processes).
  return execFileSync("ps", ["-E", "-ww", "-ax", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** ps's elapsed time, "[[dd-]hh:]mm:ss", in seconds. */
export function elapsedSeconds(etime: string): number {
  const [days, rest] = etime.includes("-") ? etime.split("-") : ["0", etime];
  const parts = rest!.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  const [h, m, sec] = parts as [number, number, number];
  return Number(days) * 86400 + h * 3600 + m * 60 + sec;
}

const inside = (root: string, p: string) => {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Processes launchd adopted (parent pid 1) that started in the last
 * `withinSeconds` and run inside one of `dirs`. macOS hides the environment
 * of its own binaries (/bin/sleep, /usr/bin/python3), so a double-forked
 * `(python3 -m http.server &)` is found by where it runs instead.
 */
export function orphansIn(dirs: string[], withinSeconds: number): number[] {
  const roots = dirs.map((d) => {
    try {
      return realpathSync(d);
    } catch {
      return d;
    }
  });
  const recent = execFileSync("ps", ["-ax", "-o", "pid=,ppid=,etime="], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length === 3 && p[1] === "1" && elapsedSeconds(p[2]!) <= withinSeconds)
    .map((p) => Number(p[0]))
    .filter((pid) => pid !== process.pid);
  if (recent.length === 0 || roots.length === 0) return [];
  // lsof exits non-zero when one of the processes is gone by now; its output is still good.
  const out = spawnSync("lsof", ["-a", "-d", "cwd", "-Fn", "-p", recent.join(",")], { encoding: "utf8" }).stdout ?? "";
  const found: number[] = [];
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && roots.some((root) => inside(root, line.slice(1)))) found.push(pid);
  }
  return found;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** SIGTERM the processes, then SIGKILL whatever is left after `graceMs`. Returns how many were still running. */
export async function stopProcesses(pids: number[], graceMs = 2000): Promise<number> {
  const live = pids.filter((pid) => pid !== process.pid && processAlive(pid));
  for (const pid of live) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // gone already
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && live.some(processAlive)) await sleep(50);
  for (const pid of live.filter(processAlive)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone already
    }
  }
  return live.length;
}

/**
 * Spawn Claude Code the way the SDK would, but keep its pid so the stage's
 * process tree can be found. Its stderr goes to `onStderr`.
 */
export function spawnClaudeCode(opts: SpawnOptions, onSpawn: (pid: number) => void, onStderr?: (data: string) => void): SpawnedProcess {
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
    signal: opts.signal,
  });
  if (child.pid) onSpawn(child.pid);
  child.stderr.on("data", (d: Buffer) => onStderr?.(d.toString("utf8")));
  // Spawned with pipes, so stdin and stdout are set; ChildProcess types them as nullable.
  return child as unknown as SpawnedProcess;
}
