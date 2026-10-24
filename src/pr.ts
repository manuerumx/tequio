/**
 * Draft pull requests for code cards, opened by Tequio itself when you ask.
 * Agents never get gh, your GitHub token or the network: Tequio pushes the
 * card's branch with your own git and opens the PR with your own gh login,
 * outside the sandbox, only for repos whose repos.allow entry has `pr`, and
 * only after you have seen what will be sent.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approve, type ActionContext } from "./actions.js";
import { readCard, type Card } from "./card.js";
import { boardBaseDir, findAllowedRepo, usesRepo } from "./code.js";
import { acquireLock } from "./fsutil.js";
import { branchExists, tryGit } from "./git.js";
import { appendProgress } from "./progress.js";
import { leftForPerson, loadState, saveState, type RunState } from "./state.js";
import { TequioError } from "./types.js";

export interface PrContext extends ActionContext {
  /** The gh binary (tests pass a stub). */
  gh?: string;
}

export interface GitHubRemote {
  host: string;
  owner: string;
  name: string;
}

/** owner/name on a GitHub host from a remote URL (scp-style, ssh:// or https://), or null for anything else. */
export function parseGitHubRemote(url: string): GitHubRemote | null {
  const m =
    /^(?:[\w.-]+@)?([\w.-]+):(?!\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url) ??
    /^(?:ssh|https?|git\+ssh):\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? { host: m[1]!, owner: m[2]!, name: m[3]! } : null;
}

export interface PrPlan {
  cardId: string;
  title: string;
  repo: string;
  remote: string;
  /** The remote's URL as configured (before any insteadOf rewriting). */
  remoteUrl: string;
  github: GitHubRemote;
  branch: string;
  /** null: the repo's default branch on GitHub. */
  base: string | null;
  commits: number;
  body: string;
  /** At Review, opening the PR also approves the card (Done). */
  approves: boolean;
}

const SECTION_CAP = 20_000;
const cap = (text: string) => (text.length > SECTION_CAP ? `${text.slice(0, SECTION_CAP)}\n\n(cut at ${SECTION_CAP / 1000}k characters)` : text);

/** Break @mentions in agent-written text so a PR body can't ping people. */
const quietMentions = (text: string) => text.replace(/(^|[^\w`])@(?=[A-Za-z0-9-])/g, "$1@​");

/** The card's Goal and Acceptance criteria sections, or the whole body if it has neither. */
function cardSections(body: string): string {
  const parts = body.split(/^(?=## )/m).filter((p) => /^## (Goal|Acceptance criteria)\b/i.test(p));
  return (parts.length ? parts.join("\n") : body).trim();
}

export function prBody(card: Card, runDir: string, branch: string): string {
  const file = (name: string) => (existsSync(join(runDir, name)) ? readFileSync(join(runDir, name), "utf8").trim() : "");
  const result = file("result.md");
  const verify = file("verify.md");
  return [
    cardSections(card.body),
    ...(result ? [`## What changed\n\n${quietMentions(cap(result))}`] : []),
    ...(verify ? [`## Verification\n\n${quietMentions(cap(verify))}`] : []),
    "---",
    `Draft opened by Tequio from card ${card.fm.id} (branch \`${branch}\`). The change was written by AI agents and checked by a separate Verify session; review it before merging.`,
  ].join("\n\n") + "\n";
}

/** Whether a card can get a PR now, and why not; cheap enough for every board render (no git calls). */
export function prAvailability(ctx: ActionContext, card: Card, state: RunState | null): { ok: true } | { ok: false; reason: string } {
  const { fm } = card;
  if (!usesRepo(fm.type) || !state?.code) return { ok: false, reason: `Card ${fm.id} has no branch; only code and mixed cards get pull requests.` };
  if (state.pr) return { ok: false, reason: `Card ${fm.id} already has a pull request: ${state.pr.url}` };
  if (fm.status !== "review" && fm.status !== "done") return { ok: false, reason: `Card ${fm.id} is ${fm.status}; a pull request can be opened at Review or once it is done.` };
  const entry = findAllowedRepo(ctx.config, boardBaseDir(ctx.board), state.code.repo);
  if (!entry?.pr) {
    return { ok: false, reason: `${state.code.repo} doesn't allow pull requests. Add \`pr: true\` to its entry in repos.allow to let Tequio open them.` };
  }
  return { ok: true };
}

/** Everything a PR would send, checked; throws with the reason when it can't be opened. Reads only. */
export function planPr(ctx: ActionContext, id: string): PrPlan {
  const card = readCard(ctx.board.findCardPath(id));
  const runDir = ctx.board.runDir(card.fm.id);
  const state = existsSync(runDir) ? loadState(runDir) : null;
  const available = prAvailability(ctx, card, state);
  if (!available.ok) throw new TequioError(available.reason);
  const ws = state!.code!;
  const entry = findAllowedRepo(ctx.config, boardBaseDir(ctx.board), ws.repo)!;
  const { remote, base } = entry.pr!;
  if (!branchExists(ws.repo, ws.branch)) throw new TequioError(`Branch ${ws.branch} is no longer in ${ws.repo}.`);
  const commits = Number(tryGit(ws.repo, ["rev-list", "--count", `${ws.base}..refs/heads/${ws.branch}`]) ?? "0");
  if (!commits) throw new TequioError(`Branch ${ws.branch} has no commits on top of ${ws.base.slice(0, 12)}; there is nothing to open a pull request for.`);
  const remoteUrl = tryGit(ws.repo, ["config", "--get", `remote.${remote}.url`]);
  if (!remoteUrl) throw new TequioError(`${ws.repo} has no remote named ${remote}. Set pr.remote in repos.allow, or add the remote.`);
  const github = parseGitHubRemote(remoteUrl);
  if (!github) throw new TequioError(`Remote ${remote} (${remoteUrl}) doesn't look like a GitHub repo, so gh can't open a pull request on it.`);
  return {
    cardId: card.fm.id,
    title: card.fm.title,
    repo: ws.repo,
    remote,
    remoteUrl,
    github,
    branch: ws.branch,
    base,
    commits,
    body: prBody(card, runDir, ws.branch),
    approves: card.fm.status === "review",
  };
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** The user's environment, minus anything that points git elsewhere, with every prompt off. */
function commandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete env[name];
  return env;
}

function runCommand(cmd: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, env: commandEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
      if (e && typeof e.code === "string") return reject(e);
      if (e?.killed) return resolve({ code: -1, stdout, stderr: `${stderr}\n(timed out after ${timeoutMs / 1000} s)` });
      resolve({ code: e ? Number(e.code ?? 1) : 0, stdout, stderr });
    });
  });
}

const lastLines = (text: string) => text.trim().split("\n").slice(-3).join(" ");
const PR_URL = /https?:\/\/\S+\/pull\/\d+/;

/**
 * Push the card's branch and open a draft PR (planned with planPr). At Review
 * it then approves the card. Returns what happened, for the CLI and the board.
 */
export async function openPr(ctx: PrContext, id: string): Promise<string> {
  const gh = ctx.gh ?? "gh";
  const first = readCard(ctx.board.findCardPath(id));
  const runDir = ctx.board.runDir(first.fm.id);
  const release = acquireLock(join(runDir, ".lock"), `Card ${first.fm.id}`);
  let plan: PrPlan;
  let url: string;
  let note = "";
  try {
    plan = planPr(ctx, id); // again, under the lock
    const { repo, remote, branch, github } = plan;
    const ghRepo = `${github.host}/${github.owner}/${github.name}`;

    try {
      await runCommand(gh, ["--version"], repo, 15_000);
    } catch {
      throw new TequioError("gh isn't installed (https://cli.github.com), so Tequio can't open the pull request. Nothing was pushed.");
    }
    const auth = await runCommand(gh, ["auth", "status", "--hostname", github.host], repo, 30_000);
    if (auth.code !== 0) throw new TequioError(`gh isn't logged in to ${github.host}. Run \`gh auth login\`, then try again. Nothing was pushed.`);

    // Push only the card's branch, without force; your hooks run, as for any push of yours.
    const local = tryGit(repo, ["rev-parse", `refs/heads/${branch}`])!;
    const listed = await runCommand("git", ["ls-remote", "--heads", remote, `refs/heads/${branch}`], repo);
    if (listed.code !== 0) throw new TequioError(`Couldn't reach ${remote}: ${lastLines(listed.stderr)}. Nothing was pushed.`);
    const remoteSha = listed.stdout.trim().split(/\s+/)[0] || null;
    if (remoteSha !== local) {
      const pushed = await runCommand("git", ["push", remote, `refs/heads/${branch}:refs/heads/${branch}`], repo);
      if (pushed.code !== 0) {
        const diverged = /non-fast-forward|fetch first|rejected/.test(pushed.stderr);
        throw new TequioError(
          diverged
            ? `${remote} already has a ${branch} that isn't part of this one, so Tequio won't overwrite it: ${lastLines(pushed.stderr)}`
            : `git push to ${remote} failed: ${lastLines(pushed.stderr)}`,
        );
      }
    } else {
      note = ` ${branch} was already on ${remote}.`;
    }

    const bodyPath = join(runDir, "pr.md");
    writeFileSync(bodyPath, plan.body);
    const created = await runCommand(
      gh,
      ["pr", "create", "--draft", "--repo", ghRepo, "--head", branch, "--title", plan.title, "--body-file", bodyPath, ...(plan.base ? ["--base", plan.base] : [])],
      repo,
    );
    const found = PR_URL.exec(created.stdout)?.[0] ?? (/already exists/i.test(created.stderr) ? PR_URL.exec(created.stderr)?.[0] : undefined);
    if (!found) {
      throw new TequioError(`${branch} is on ${remote}, but gh couldn't open the pull request: ${lastLines(created.stderr || created.stdout)} Try again; the push is skipped next time.`);
    }
    url = found;
    if (created.code !== 0) note += " It already had a pull request, so Tequio recorded that one.";

    const state = loadState(runDir)!;
    if (leftForPerson(state).some((l) => l.action === "push")) note += " That covers the push left for you.";
    state.pr = { url, remote, branch, base: plan.base, at: (ctx.now ?? (() => new Date()))().toISOString() };
    saveState(runDir, state);
    appendProgress(runDir, {
      time: (ctx.now ?? (() => new Date()))(),
      stage: "run",
      outcome: "pull request",
      summary: `Pushed ${branch} to ${remote} and opened a draft pull request (${url}).${note} The body is in pr.md.`,
    });
  } finally {
    release();
  }
  const message = `Draft pull request for card ${plan.cardId}: ${url}.${note}`;
  return plan.approves ? `${message} ${approve(ctx, id)}` : message;
}
