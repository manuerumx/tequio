import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { approve } from "../src/actions.js";
import { readCard } from "../src/card.js";
import { DEFAULT_CONFIG, parseConfig, type Config } from "../src/config.js";
import { defaultFakeOutput, FakeExecutor, type FakeScript } from "../src/executors/fake.js";
import type { StageRequest } from "../src/executors/types.js";
import { openPr, parseGitHubRemote, planPr } from "../src/pr.js";
import { runCard } from "../src/runner.js";
import { cardView } from "../src/server/views.js";
import { createApp } from "../src/server/app.js";
import { BoardWatcher } from "../src/server/events.js";
import { loadOrCreateToken } from "../src/server/security.js";
import type { PrPreview } from "../src/shared/api-types.js";
import { loadState } from "../src/state.js";
import { tempBoard, tempDir, writeCard } from "./helpers.js";

/** git for test fixtures; never the user's hooks or signing. */
function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
}

const GITHUB_URL = "https://github.com/acme/demo.git";
const BRANCH = "tequio/0007-add-a-greeting";
const planBodyOnDisk = (runDir: string) => readFileSync(join(runDir, "pr.md"), "utf8");

/**
 * A repo whose origin says github.com but, through insteadOf, pushes to a
 * local bare repo, so pushes are real and nothing leaves the machine.
 */
function makeRepo() {
  const dir = tempDir("tequio-pr-repo-");
  const bare = tempDir("tequio-pr-origin-");
  g(bare, "init", "-q", "--bare");
  g(dir, "init", "-q", "-b", "main");
  g(dir, "config", "user.name", "Test");
  g(dir, "config", "user.email", "test@localhost");
  writeFileSync(join(dir, "README.md"), "# demo\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "init");
  g(dir, "remote", "add", "origin", GITHUB_URL);
  g(dir, "config", `url.${bare}.insteadOf`, GITHUB_URL);
  g(dir, "push", "-q", "origin", "main");
  return { dir, bare };
}

/** A gh that records its arguments; flag files in its folder make it fail in different ways. */
function stubGh() {
  const dir = tempDir("tequio-gh-");
  const log = join(dir, "calls.log");
  const path = join(dir, "gh");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$1" in
  --version) echo "gh version 0.0.0 (stub)" ;;
  auth) [ -f "${dir}/no-auth" ] && { echo "not logged in" >&2; exit 1; }; exit 0 ;;
  pr)
    [ -f "${dir}/fail-pr" ] && { echo "GraphQL: Something went wrong (createPullRequest)" >&2; exit 1; }
    [ -f "${dir}/exists" ] && { echo 'a pull request for branch "x" into branch "main" already exists:' >&2; echo "https://github.com/acme/demo/pull/7" >&2; exit 1; }
    for a in "$@"; do [ "$prev" = "--body-file" ] && cp "$a" "${dir}/body.md"; prev="$a"; done
    echo "https://github.com/acme/demo/pull/42" ;;
esac
`,
  );
  chmodSync(path, 0o755);
  const flag = (name: "no-auth" | "fail-pr" | "exists", on = true) => (on ? writeFileSync(join(dir, name), "") : rmSync(join(dir, name), { force: true }));
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { path, dir, flag, calls };
}

const CARD = (repo: string) => `---
id: 0007
title: Add a greeting
type: code
status: ready
gate_plan: false
repo: ${repo}
---
## Goal
Add greet() to the repo.

## Acceptance criteria
- greet() returns "hi"

## Context
Private notes that stay out of the PR.
`;

/** A code card at Review; `pr` is the repo's pr setting (null: none). */
async function setup(pr: unknown = true, script: FakeScript = {}) {
  const { dir: repo, bare } = makeRepo();
  const board = tempBoard();
  writeCard(board, CARD(repo), "0007-add-a-greeting.card.md");
  const fake = new FakeExecutor({
    implement: (req: StageRequest) => {
      writeFileSync(join(req.workDir, "greet.js"), "export const greet = () => 'hi';\n");
      return { output: { status: "done", summary: "Added greet().", output_markdown: "# Result\n\nAdded greet(). Thanks @octocat for the idea." } };
    },
    ...script,
  });
  const config: Config = { ...DEFAULT_CONFIG, repos: { allow: [{ path: repo, ...(pr === null ? {} : { pr: pr as true }) }] } };
  const summary = await runCard({ board, config, getExecutor: () => fake, now: () => new Date("2026-10-24T12:00:00Z") }, "7");
  expect(summary.status).toBe("review");
  const gh = stubGh();
  const ctx = { board, config, gh: gh.path, now: () => new Date("2026-10-24T12:30:00Z") };
  const remoteBranch = () => {
    try {
      return g(bare, "rev-parse", `refs/heads/${BRANCH}`);
    } catch {
      return null;
    }
  };
  return { repo, bare, board, config, ctx, gh, remoteBranch, runDir: board.runDir("0007"), fm: () => readCard(board.findCardPath("7")).fm };
}

describe("parseGitHubRemote", () => {
  it.each([
    ["git@github.com:acme/demo.git", { host: "github.com", owner: "acme", name: "demo" }],
    ["https://github.com/acme/demo", { host: "github.com", owner: "acme", name: "demo" }],
    ["https://user@github.com/acme/demo.git", { host: "github.com", owner: "acme", name: "demo" }],
    ["ssh://git@github.example.com:2222/acme/my.repo.git", { host: "github.example.com", owner: "acme", name: "my.repo" }],
    ["/tmp/origin.git", null],
    ["file:///tmp/origin.git", null],
    ["https://github.com/acme", null],
  ])("%s", (url, want) => {
    expect(parseGitHubRemote(url)).toEqual(want);
  });
});

describe("pr in repos.allow", () => {
  it("accepts true or a remote and base, nothing else", () => {
    const parse = (pr: unknown) => parseConfig(JSON.stringify({ repos: { allow: [{ path: "/r", pr }] } }));
    expect(() => parse(true)).not.toThrow();
    expect(() => parse({ remote: "upstream", base: "develop" })).not.toThrow();
    expect(() => parse({ force: true })).toThrow();
    expect(() => parse(false)).toThrow();
  });
});

describe("draft pull requests", () => {
  it("previews what it will send, with the card's goal and criteria but not its other notes", async () => {
    const t = await setup();
    const plan = planPr(t.ctx, "7");
    expect(plan).toMatchObject({ remote: "origin", remoteUrl: GITHUB_URL, github: { owner: "acme", name: "demo" }, branch: BRANCH, base: null, commits: 1, approves: true });
    expect(plan.body).toContain("## Goal\nAdd greet() to the repo.");
    expect(plan.body).toContain('- greet() returns "hi"');
    expect(plan.body).not.toContain("Private notes");
    expect(plan.body).toContain("## What changed");
    expect(plan.body).toContain("## Verification");
    expect(plan.body).toContain("Draft opened by Tequio from card 0007");
    // Agent text can't ping people.
    expect(plan.body).toContain("@​octocat");
    // Planning sends nothing.
    expect(t.gh.calls()).toEqual([]);
    expect(t.remoteBranch()).toBeNull();
  });

  it("pushes only the card's branch, opens a draft and approves the card", async () => {
    const t = await setup();
    const message = await openPr(t.ctx, "7");

    expect(message).toContain("Draft pull request for card 0007: https://github.com/acme/demo/pull/42.");
    expect(message).toContain("Card 0007 is done.");
    expect(t.remoteBranch()).toBe(g(t.repo, "rev-parse", `refs/heads/${BRANCH}`));
    expect(g(t.bare, "for-each-ref", "--format=%(refname)")).toBe(`refs/heads/main\nrefs/heads/${BRANCH}`);
    const create = t.gh.calls().find((c) => c.startsWith("pr create"))!;
    expect(create).toBe(`pr create --draft --repo github.com/acme/demo --head ${BRANCH} --title Add a greeting --body-file ${join(t.runDir, "pr.md")}`);
    expect(readFileSync(join(t.gh.dir, "body.md"), "utf8")).toBe(planBodyOnDisk(t.runDir));
    expect(t.gh.calls()).toContain("auth status --hostname github.com");

    expect(t.fm().status).toBe("done");
    expect(loadState(t.runDir)?.pr).toEqual({ url: "https://github.com/acme/demo/pull/42", remote: "origin", branch: BRANCH, base: null, at: "2026-10-24T12:30:00.000Z" });
    const progress = readFileSync(join(t.runDir, "PROGRESS.md"), "utf8");
    expect(progress).toContain("pull request");
    expect(progress).toContain(`Branch ${BRANCH} is on origin with a draft pull request: https://github.com/acme/demo/pull/42.`);
    const view = cardView(t.board, t.config, readCard(t.board.findCardPath("7")));
    expect(view).toMatchObject({ pr: { url: "https://github.com/acme/demo/pull/42" }, canOpenPr: false });
    await expect(openPr(t.ctx, "7")).rejects.toThrow(/already has a pull request/);
  });

  it("passes the configured base and remote", async () => {
    const t = await setup({ base: "main" });
    await openPr(t.ctx, "7");
    expect(t.gh.calls().find((c) => c.startsWith("pr create"))).toMatch(/ --base main$/);
  });

  it("is refused for repos without pr, and for cards that aren't at Review or Done", async () => {
    const t = await setup(null);
    expect(() => planPr(t.ctx, "7")).toThrow(/doesn't allow pull requests. Add `pr: true`/);
    expect(cardView(t.board, t.config, readCard(t.board.findCardPath("7"))).canOpenPr).toBe(false);
    await expect(openPr(t.ctx, "7")).rejects.toThrow(/doesn't allow pull requests/);
    expect(t.gh.calls()).toEqual([]);

    const u = await setup();
    expect(cardView(u.board, u.config, readCard(u.board.findCardPath("7"))).canOpenPr).toBe(true);
    const path = u.board.findCardPath("7");
    writeFileSync(path, readFileSync(path, "utf8").replace("status: review", "status: in_progress"));
    expect(() => planPr(u.ctx, "7")).toThrow(/is in_progress; a pull request can be opened at Review/);
  });

  it("refuses a remote that isn't on GitHub", async () => {
    const t = await setup();
    g(t.repo, "remote", "set-url", "origin", t.bare);
    expect(() => planPr(t.ctx, "7")).toThrow(/doesn't look like a GitHub repo/);
  });

  it("pushes nothing when gh isn't logged in or isn't installed", async () => {
    const t = await setup();
    t.gh.flag("no-auth");
    await expect(openPr(t.ctx, "7")).rejects.toThrow(/gh isn't logged in to github.com. Run `gh auth login`.*Nothing was pushed/);
    await expect(openPr({ ...t.ctx, gh: join(t.gh.dir, "missing-gh") }, "7")).rejects.toThrow(/gh isn't installed/);
    expect(t.remoteBranch()).toBeNull();
    expect(t.fm().status).toBe("review");
  });

  it("keeps the card at Review when gh fails after the push, and skips the push on the retry", async () => {
    const t = await setup();
    t.gh.flag("fail-pr");
    await expect(openPr(t.ctx, "7")).rejects.toThrow(/is on origin, but gh couldn't open the pull request: GraphQL: Something went wrong/);
    expect(t.remoteBranch()).not.toBeNull();
    expect(t.fm().status).toBe("review");
    expect(loadState(t.runDir)?.pr).toBeUndefined();

    t.gh.flag("fail-pr", false);
    const message = await openPr(t.ctx, "7");
    expect(message).toContain(`${BRANCH} was already on origin.`);
    expect(t.fm().status).toBe("done");
  });

  it("says when the pull request covers a push Verify left for you", async () => {
    const push = { criterion: "The branch is pushed", pass: false, evidence: "Not pushed.", needs_person: { action: "push", todo: `git push origin ${BRANCH}` } };
    const t = await setup(true, {
      verify: (req: StageRequest) => ({ output: { ...defaultFakeOutput(req), verdict: "fail", criteria: [push] } }),
    });
    expect(await openPr(t.ctx, "7")).toContain("That covers the push left for you.");
  });

  it("won't run while something else holds the card", async () => {
    const t = await setup();
    writeFileSync(join(t.runDir, ".lock"), String(process.ppid));
    await expect(openPr(t.ctx, "7")).rejects.toThrow(/already running/);
    expect(t.gh.calls()).toEqual([]);
    expect(t.remoteBranch()).toBeNull();
  });

  it("records a pull request that already exists", async () => {
    const t = await setup();
    t.gh.flag("exists");
    expect(await openPr(t.ctx, "7")).toContain("https://github.com/acme/demo/pull/7");
    expect(loadState(t.runDir)?.pr?.url).toBe("https://github.com/acme/demo/pull/7");
  });

  it("won't overwrite a different branch of the same name on the remote", async () => {
    const t = await setup();
    const other = tempDir("tequio-pr-other-");
    g(other, "clone", "-q", t.bare, ".");
    g(other, "checkout", "-q", "-b", BRANCH);
    writeFileSync(join(other, "other.txt"), "someone else's work\n");
    g(other, "add", "-A");
    g(other, "-c", "user.name=O", "-c", "user.email=o@localhost", "commit", "-q", "-m", "other");
    g(other, "push", "-q", "origin", BRANCH);
    const theirs = t.remoteBranch();

    await expect(openPr(t.ctx, "7")).rejects.toThrow(/origin already has a tequio\/0007-add-a-greeting that isn't part of this one/);
    expect(t.remoteBranch()).toBe(theirs);
    expect(t.gh.calls().some((c) => c.startsWith("pr create"))).toBe(false);
    expect(t.fm().status).toBe("review");
  });

  it("opens one for a card that is already done, without approving it again", async () => {
    const t = await setup();
    approve(t.ctx, "7");
    expect(t.fm().status).toBe("done");
    expect(planPr(t.ctx, "7").approves).toBe(false);
    const message = await openPr(t.ctx, "7");
    expect(message).toBe("Draft pull request for card 0007: https://github.com/acme/demo/pull/42.");
    expect(t.remoteBranch()).not.toBeNull();
  });
});

describe("pull requests from the board", () => {
  it("previews without sending, then pushes and opens on the second request", async () => {
    const t = await setup();
    const token = loadOrCreateToken(t.board);
    const app = createApp({ board: t.board, config: () => t.config, token, port: () => 4310, watcher: new BoardWatcher(t.board, 10), onChange: vi.fn(), gh: t.gh.path });
    const headers = { cookie: `tequio_token=${token}`, "content-type": "application/json", "x-tequio": "1", origin: "http://127.0.0.1:4310" };

    const preview = (await (await app.request("http://127.0.0.1:4310/api/cards/7/pr", { headers })).json()) as PrPreview;
    expect(preview).toMatchObject({ remote: "origin", repo: "acme/demo", branch: BRANCH, base: null, commits: 1, title: "Add a greeting", approves: true });
    expect(preview.body).toContain("## What changed");
    expect(t.gh.calls()).toEqual([]);

    // Writes need the board's header, like every other action.
    expect((await app.request("http://127.0.0.1:4310/api/cards/7/pr", { method: "POST", headers: { ...headers, "x-tequio": "" }, body: "{}" })).status).toBe(403);
    expect(t.remoteBranch()).toBeNull();

    const res = await app.request("http://127.0.0.1:4310/api/cards/7/pr", { method: "POST", headers, body: "{}" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { message: string; card: { status: string; pr: { url: string } } };
    expect(body.message).toContain("https://github.com/acme/demo/pull/42");
    expect(body.card).toMatchObject({ status: "done", pr: { url: "https://github.com/acme/demo/pull/42" } });

    const again = await app.request("http://127.0.0.1:4310/api/cards/7/pr", { headers });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toMatch(/already has a pull request/);
  });
});

describe("tequio pr", () => {
  const ROOT = fileURLToPath(new URL("..", import.meta.url));
  const tequio = (board: string, gh: string, ...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, TEQUIO_BOARD: board, PATH: `${dirname(gh)}:${process.env.PATH}` };
    delete env.TEQUIO_ANTHROPIC_API_KEY;
    const res = spawnSync(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "src", "cli.ts"), ...args], { env, encoding: "utf8", input: "" });
    return { code: res.status, out: res.stdout, err: res.stderr };
  };

  it("shows what it sends, asks first, and pushes with --yes", async () => {
    const t = await setup();
    const board = t.board.root;
    writeFileSync(t.board.configPath, readFileSync(t.board.configPath, "utf8").replace(/^  allow: \[\]/m, `  allow: [{ path: "${t.repo}", pr: true }]`));

    const show = tequio(board, t.gh.path, "show", "7");
    expect(show.out).toContain("pr:      none yet; tequio pr 0007 pushes the branch and opens a draft");

    const asked = tequio(board, t.gh.path, "pr", "7");
    expect(asked).toMatchObject({ code: 1, err: expect.stringMatching(/asks before pushing; pass --yes/) });
    expect(asked.out).toContain(`push ${BRANCH} (1 commit) to origin (${GITHUB_URL})`);
    expect(asked.out).toContain("then approve the card (Done)");
    expect(asked.out).toContain("Title: Add a greeting");
    expect(t.remoteBranch()).toBeNull();

    const done = tequio(board, t.gh.path, "pr", "7", "--yes");
    expect(done.err).toBe("");
    expect(done.out).toContain("Draft pull request for card 0007: https://github.com/acme/demo/pull/42.");
    expect(t.remoteBranch()).not.toBeNull();
    expect(tequio(board, t.gh.path, "show", "7").out).toContain("pr:      https://github.com/acme/demo/pull/42");
  });
});
