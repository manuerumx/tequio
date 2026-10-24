/**
 * Code cards: which repos they may use, the paths their sandbox protects,
 * and the setup command Tequio runs in a new worktree.
 */
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { envFileCandidates, passthroughEnv } from "./auth.js";
import type { Board } from "./board.js";
import { slugify, type CardFrontmatter } from "./card.js";
import type { Config } from "./config.js";
import { expandHome } from "./publish.js";

/** Code and mixed cards work in a worktree of a repo. */
export function usesRepo(type: CardFrontmatter["type"]): boolean {
  return type === "code" || type === "mixed";
}

export interface RepoEntry {
  /** Absolute, symlinks resolved. */
  path: string;
  /** As written in config.yaml, for display. */
  label: string;
  setup: string | null;
  test: string | null;
  /** Set when the repo opts in to pull requests (`pr` in repos.allow). */
  pr: { remote: string; base: string | null } | null;
}

/** Relative paths in config.yaml and on cards are relative to the folder that holds the board. */
export function boardBaseDir(board: Board): string {
  return dirname(board.root);
}

export function resolveRepoPath(path: string, baseDir: string): string {
  const abs = resolve(baseDir, expandHome(path));
  return existsSync(abs) ? realpathSync(abs) : abs;
}

export function allowedRepos(config: Config, baseDir: string): RepoEntry[] {
  return config.repos.allow.map((entry) => {
    const e = typeof entry === "string" ? { path: entry } : entry;
    const pr = "pr" in e && e.pr ? { remote: (e.pr !== true && e.pr.remote) || "origin", base: (e.pr !== true && e.pr.base) || null } : null;
    return { path: resolveRepoPath(e.path, baseDir), label: e.path, setup: e.setup ?? null, test: e.test ?? null, pr };
  });
}

export function findAllowedRepo(config: Config, baseDir: string, repo: string): RepoEntry | null {
  const want = resolveRepoPath(repo, baseDir);
  return allowedRepos(config, baseDir).find((r) => r.path === want) ?? null;
}

export function branchFor(fm: Pick<CardFrontmatter, "id" | "title">): string {
  return `tequio/${fm.id}-${slugify(fm.title).slice(0, 40).replace(/-+$/, "")}`;
}

/** Credentials and Tequio's own secrets: unreadable to sandboxed commands. */
const HOME_SECRETS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/gh",
  ".config/gcloud",
  ".azure",
  ".kube",
  ".docker",
  ".netrc",
  ".git-credentials",
  ".pypirc",
  ".claude",
  ".claude.json",
  "Library/Keychains",
];

/**
 * What a code card's shell commands may not read or write. Writes are already
 * limited to the worktree and temp; the repo's shared .git is the exception
 * git needs, so its branches, HEAD, index and excludes are made read-only here.
 * Tequio itself commits, outside the sandbox.
 */
export function sandboxPaths(board: Board, gitCommonDir: string, home = homedir()): { denyRead: string[]; denyWrite: string[] } {
  return {
    denyRead: [
      ...HOME_SECRETS.map((p) => join(home, p)),
      board.agentConfigDir,
      join(board.root, ".server-token"),
      ...envFileCandidates(),
    ],
    denyWrite: ["refs", "packed-refs", "HEAD", "index", "info"].map((p) => join(gitCommonDir, p)),
  };
}

export interface SetupResult {
  ok: boolean;
  exitCode: number | null;
  /** The last lines of output, for the card's error. */
  tail: string;
  timedOut: boolean;
  aborted: boolean;
}

export const SETUP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Run the repo's setup command in a fresh worktree, before any agent edits.
 * It runs your own code at your commit, outside the sandbox, with the clean
 * environment (no API key). Output goes to `logPath`.
 */
export function runSetup(opts: {
  command: string;
  cwd: string;
  logPath: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SetupResult> {
  return new Promise((done) => {
    const log = createWriteStream(opts.logPath, { flags: "a" });
    log.write(`$ ${opts.command}\n`);
    const child = spawn("/bin/sh", ["-c", opts.command], {
      cwd: opts.cwd,
      env: passthroughEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // its own process group, so a timeout stops everything it started
    });
    const tail: string[] = [];
    const keep = (chunk: Buffer) => {
      log.write(chunk);
      tail.push(...chunk.toString("utf8").split("\n").filter(Boolean));
      tail.splice(0, Math.max(0, tail.length - 10));
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    let aborted = false;
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs ?? SETUP_TIMEOUT_MS);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let finished = false;
    const finish = (exitCode: number | null) => {
      if (finished) return; // "error" can be followed by "close"
      finished = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      log.end(`\n[exit ${exitCode ?? "killed"}]\n`);
      done({ ok: exitCode === 0 && !timedOut && !aborted, exitCode, tail: tail.join("\n"), timedOut, aborted });
    };
    child.on("error", (err) => {
      tail.push(err.message);
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}
