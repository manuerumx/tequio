/**
 * Git operations Tequio runs itself, outside the agent sandbox. Hooks are
 * always off (a hook in the worktree is code the agent could have edited),
 * commits are unsigned (a signing prompt would stall an unattended run), and
 * nothing here ever talks to a remote.
 */
import { execFileSync } from "node:child_process";
import { TequioError } from "./types.js";

const SAFE_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

/** The user's environment without variables that would point git at another repo or prompt for input. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete env[name];
  return env;
}

function run(cwd: string, args: string[]): string {
  return execFileSync("git", [...SAFE_FLAGS, ...args], {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  }).trimEnd();
}

/** Run git; a failure throws with git's own message. */
export function git(cwd: string, args: string[]): string {
  try {
    return run(cwd, args);
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    const detail = (e.stderr || e.message).trim().split("\n").slice(-3).join(" ");
    throw new TequioError(`git ${args[0]} failed: ${detail}`);
  }
}

/** Run git; null when it exits non-zero (for queries whose failure is an answer). */
export function tryGit(cwd: string, args: string[]): string | null {
  try {
    return run(cwd, args);
  } catch {
    return null;
  }
}

export interface RepoInfo {
  /** Top of the repo's main working tree. */
  root: string;
  /** The shared .git directory (the same for every worktree of the repo). */
  commonDir: string;
  head: string;
}

/** Facts about the repo at `path`, or why it can't be used. */
export function repoInfo(path: string): RepoInfo | { problem: string } {
  const root = tryGit(path, ["rev-parse", "--show-toplevel"]);
  if (!root) return { problem: `${path} is not a git repository` };
  const commonDir = git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const head = tryGit(path, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  if (!head) return { problem: `${root} has no commits yet` };
  return { root, commonDir, head };
}

export function branchExists(repo: string, branch: string): boolean {
  return tryGit(repo, ["show-ref", "--verify", "-q", `refs/heads/${branch}`]) !== null;
}

export function createWorktree(repo: string, path: string, branch: string, base: string): void {
  if (branchExists(repo, branch)) {
    throw new TequioError(`Branch ${branch} already exists in ${repo}. Rename or delete it, then retry.`);
  }
  git(repo, ["worktree", "add", "-q", "-b", branch, path, base]);
}

export function removeWorktree(repo: string, path: string, opts: { force?: boolean } = {}): void {
  git(repo, ["worktree", "remove", ...(opts.force ? ["--force", "--force"] : []), path]);
  tryGit(repo, ["worktree", "prune"]);
}

export function renameBranch(repo: string, from: string, to: string): void {
  git(repo, ["branch", "-m", from, to]);
}

/** The branch the worktree has checked out, or null when HEAD is detached. */
export function currentBranch(worktree: string): string | null {
  return tryGit(worktree, ["symbolic-ref", "--short", "-q", "HEAD"]) || null;
}

export function headSha(worktree: string): string {
  return git(worktree, ["rev-parse", "HEAD"]);
}

function identityFlags(worktree: string): string[] {
  const name = tryGit(worktree, ["config", "user.name"]);
  const email = tryGit(worktree, ["config", "user.email"]);
  return [...(name ? [] : ["-c", "user.name=Tequio"]), ...(email ? [] : ["-c", "user.email=tequio@localhost"])];
}

/** Paths `git status` reports: untracked ones (setup output git doesn't ignore) and changed tracked ones. */
export function worktreeChanges(worktree: string): { untracked: string[]; changed: string[] } {
  const lines = git(worktree, ["status", "--porcelain", "-z", "--untracked-files=normal"]).split("\0").filter(Boolean);
  const untracked: string[] = [];
  const changed: string[] = [];
  for (const line of lines) (line.startsWith("??") ? untracked : changed).push(line.slice(3));
  return { untracked, changed };
}

/**
 * Commit everything in the worktree except `exclude` (what the setup command
 * created). Returns the new commit, or null when nothing changed.
 */
export function commitAll(worktree: string, message: string, exclude: string[] = []): string | null {
  git(worktree, ["add", "-A", "--", ".", ...exclude.map((p) => `:(exclude,literal)${p}`)]);
  if (tryGit(worktree, ["diff", "--cached", "--quiet"]) !== null) return null;
  git(worktree, [...identityFlags(worktree), "commit", "-q", "--no-verify", "-m", message]);
  return headSha(worktree);
}

/**
 * Put the worktree back at `sha`: tracked changes are discarded and new
 * untracked files removed. Ignored files (build output, caches) and `keep`
 * (what the setup command created) stay.
 */
export function restoreTo(worktree: string, sha: string, keep: string[] = []): { changed: boolean } {
  const { untracked, changed } = worktreeChanges(worktree);
  const dirty = changed.length > 0 || untracked.some((p) => !keep.includes(p)) || headSha(worktree) !== sha;
  if (!dirty) return { changed: false };
  git(worktree, ["reset", "-q", "--hard", sha]);
  git(worktree, ["clean", "-fdq", ...keep.flatMap((p) => ["-e", `/${p.replace(/([\\*?[\]!#])/g, "\\$1")}`])]);
  return { changed: true };
}

const DIFF_CAP_BYTES = 200 * 1024;

/** branch.md: the branch, its commits on top of the base, the diffstat and the diff (capped). */
export function branchSummary(worktree: string, info: { branch: string; base: string; repo: string }): string {
  const range = `${info.base}..HEAD`;
  const commits = git(worktree, ["log", "--reverse", "--format=- `%h` %s", range]);
  const stat = git(worktree, ["diff", "--stat", info.base, "HEAD"]);
  let diff = git(worktree, ["diff", info.base, "HEAD"]);
  let capped = "";
  if (Buffer.byteLength(diff) > DIFF_CAP_BYTES) {
    diff = Buffer.from(diff).subarray(0, DIFF_CAP_BYTES).toString("utf8");
    capped = `\n\nThe diff is cut at ${DIFF_CAP_BYTES / 1024} KB. See the whole change with \`git -C ${info.repo} diff ${info.base.slice(0, 12)} ${info.branch}\`.`;
  }
  // A fence longer than any backtick run in the diff, so the diff can't close it.
  const longest = Math.max(2, ...[...diff.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return [
    `# Branch \`${info.branch}\``,
    `In \`${info.repo}\`, on top of \`${info.base.slice(0, 12)}\`. Local until you open a pull request; agents never push.`,
    `## Commits\n\n${commits || "(none yet)"}`,
    `## Files\n\n${stat ? `${fence}\n${stat}\n${fence}` : "(no changes)"}`,
    `## Diff\n\n${diff ? `${fence}diff\n${diff}\n${fence}` : "(no changes)"}${capped}`,
  ].join("\n\n") + "\n";
}
