import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { answer, approve, cancel, reset, retry } from "../src/actions.js";
import type { Board } from "../src/board.js";
import { readCard } from "../src/card.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { findWork } from "../src/dispatcher.js";
import { defaultFakeOutput, FakeExecutor, type FakeScript } from "../src/executors/fake.js";
import type { StageRequest } from "../src/executors/types.js";
import { branchSummary, commitAll, restoreTo } from "../src/git.js";
import { runCard } from "../src/runner.js";
import { cardView } from "../src/server/views.js";
import { loadState } from "../src/state.js";
import { tempBoard, tempDir, writeCard } from "./helpers.js";

/** git for test fixtures; never the user's hooks or signing. */
function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
}

function makeRepo(): string {
  const dir = tempDir("tequio-repo-");
  g(dir, "init", "-q", "-b", "main");
  g(dir, "config", "user.name", "Test");
  g(dir, "config", "user.email", "test@localhost");
  writeFileSync(join(dir, "README.md"), "# demo\n");
  writeFileSync(join(dir, ".gitignore"), "ignored/\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "init");
  return dir;
}

const BRANCH = "tequio/0007-add-a-greeting";

function codeCard(repo: string | null) {
  return `---
id: 0007
title: Add a greeting
type: code
status: ready
gate_plan: false
repo: ${repo ?? "null"}
---
## Goal
Add greet() to the repo.

## Acceptance criteria
- greet() returns "hi"
`;
}

/** Implement as an agent would: write the change into its working directory. */
const writeGreet = (req: StageRequest) => {
  writeFileSync(join(req.workDir, "greet.js"), "export const greet = () => 'hi';\n");
  return {};
};

function setup(script: FakeScript = {}, opts: { entry?: { setup?: string; test?: string }; allow?: boolean; repo?: string | null } = {}) {
  const repo = makeRepo();
  const board = tempBoard();
  const cardRepo = opts.repo === undefined ? repo : opts.repo;
  writeCard(board, codeCard(cardRepo), "0007-add-a-greeting.card.md");
  const fake = new FakeExecutor({ implement: writeGreet, ...script });
  let config: Config = {
    ...DEFAULT_CONFIG,
    repos: { allow: opts.allow === false ? [] : [{ path: repo, ...opts.entry }] },
  };
  const deps = () => ({ board, config, getExecutor: () => fake, now: () => new Date("2026-10-23T12:00:00Z") });
  return {
    repo,
    board,
    fake,
    run: () => runCard(deps(), "7"),
    ctx: () => ({ board, config }),
    setConfig: (c: Config) => {
      config = c;
    },
    runDir: board.runDir("0007"),
    worktree: board.worktreeDir("0007"),
  };
}

const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
const fm = (board: Board) => readCard(board.findCardPath("7")).fm;

describe("code cards", () => {
  it("runs in its own worktree and commits Implement to the card's branch", async () => {
    const { repo, board, fake, run, runDir, worktree } = setup();
    const base = g(repo, "rev-parse", "main");
    const summary = await run();

    expect(summary.status).toBe("review");
    expect(existsSync(join(worktree, "greet.js"))).toBe(true);
    expect(g(repo, "log", "--format=%s", BRANCH).split("\n")).toEqual(["0007: Add a greeting (implement attempt 1)", "init"]);
    expect(g(repo, "log", "-1", "--format=%B", BRANCH)).toContain("Tequio-Card: 0007");
    // The repo's own checkout and main are untouched.
    expect(g(repo, "rev-parse", "main")).toBe(base);
    expect(existsSync(join(repo, "greet.js"))).toBe(false);

    const state = loadState(runDir)!;
    expect(state.code).toMatchObject({ repo, branch: BRANCH, base, worktree, setupDone: true });

    const [research, plan, implement, verify] = fake.requests;
    expect(research).toMatchObject({ workDir: worktree, readableDirs: [runDir], writableDirs: [], capabilities: ["read_files", "web_search", "web_fetch"] });
    expect(research).not.toHaveProperty("sandbox");
    expect(plan!.capabilities).toEqual(["read_files"]);
    expect(implement).toMatchObject({ workDir: worktree, writableDirs: [worktree], capabilities: ["read_files", "write_files", "bash"] });
    expect(implement!.sandbox!.denyWrite).toEqual(
      ["refs", "packed-refs", "HEAD", "index", "info"].map((p) => join(state.code!.gitCommonDir, p)),
    );
    expect(implement!.sandbox!.denyRead).toEqual(expect.arrayContaining([board.agentConfigDir, join(board.root, ".server-token")]));
    expect(verify).toMatchObject({ workDir: worktree, writableDirs: [], capabilities: ["read_files", "bash"] });
    expect(verify!.sandbox).toBeDefined();
    expect(implement!.systemPrompt).toContain("Rules for code cards");
    expect(implement!.prompt).toContain(`- Branch: ${BRANCH}, started from ${base}`);
    expect(verify!.prompt).toContain("greet.js | 1 +");

    expect(read(runDir, "result.md")).toMatch(/Committed [0-9a-f]{12} to branch tequio\/0007-add-a-greeting\. The commits and diff are in branch\.md\./);
    const branchMd = read(runDir, "branch.md");
    expect(branchMd).toContain(`# Branch \`${BRANCH}\``);
    expect(branchMd).toContain("+export const greet = () => 'hi';");
    expect(read(runDir, "PROGRESS.md")).toContain(`Created branch ${BRANCH} from ${base.slice(0, 12)}`);
    expect(cardView(board, DEFAULT_CONFIG, readCard(board.findCardPath("7")))).toMatchObject({ repo, branch: BRANCH });
  });

  it("runs the setup command once before any stage and never commits what it left", async () => {
    const seen: boolean[] = [];
    const { repo, run, runDir, worktree } = setup(
      { research: (req) => (seen.push(existsSync(join(req.workDir, "setup-output.txt"))), {}) },
      { entry: { setup: "mkdir -p ignored && echo cache > ignored/c && echo built > setup-output.txt && echo $ANTHROPIC_API_KEY > key.txt" } },
    );
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    try {
      expect((await run()).status).toBe("review");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    expect(seen).toEqual([true]);
    expect(read(worktree, "key.txt").trim()).toBe("");
    expect(g(repo, "show", "--name-only", "--format=", BRANCH)).toBe("greet.js");
    expect(read(runDir, "logs/setup.log")).toContain("$ mkdir -p ignored");
    expect(read(runDir, "PROGRESS.md")).toMatch(/which Tequio will not commit: (key\.txt, setup-output\.txt|setup-output\.txt, key\.txt)/);
  });

  it("fails at pick-up when the repo is not on repos.allow, and retry checks again", async () => {
    const t = setup({}, { allow: false });
    expect((await t.run()).status).toBe("failed");
    expect(fm(t.board).error).toMatch(/is not on repos\.allow in config\.yaml/);
    expect(t.fake.requests).toHaveLength(0);
    expect(existsSync(t.worktree)).toBe(false);

    t.setConfig({ ...DEFAULT_CONFIG, repos: { allow: [t.repo] } });
    retry(t.ctx(), "7");
    expect((await t.run()).status).toBe("review");
  });

  it("fails at pick-up without a repo, or with a folder that is not a git repo", async () => {
    const none = setup({}, { repo: null });
    expect((await none.run()).status).toBe("failed");
    expect(fm(none.board).error).toMatch(/Code cards need a repo/);

    const plain = tempDir();
    const notGit = setup({}, { repo: plain });
    notGit.setConfig({ ...DEFAULT_CONFIG, repos: { allow: [plain] } });
    expect((await notGit.run()).status).toBe("failed");
    expect(fm(notGit.board).error).toMatch(/is not a git repository/);
  });

  it("fails the card when setup fails, and retry runs setup again", async () => {
    const t = setup({}, { entry: { setup: "echo broken >&2; exit 3" } });
    expect((await t.run()).status).toBe("failed");
    expect(fm(t.board).error).toMatch(/Setup \(echo broken >&2; exit 3\) exited with 3/);
    expect(read(t.runDir, "PROGRESS.md")).toContain("broken");
    expect(t.fake.requests).toHaveLength(0);

    t.setConfig({ ...DEFAULT_CONFIG, repos: { allow: [{ path: t.repo, setup: "echo fixed > fixed.txt" }] } });
    retry(t.ctx(), "7");
    expect((await t.run()).status).toBe("review");
    expect(existsSync(join(t.worktree, "fixed.txt"))).toBe(true);
  });

  it("puts the worktree back after Verify, keeping ignored files", async () => {
    const { run, runDir, worktree } = setup({
      verify: (req) => {
        writeFileSync(join(req.workDir, "greet.js"), "broken by verify\n");
        writeFileSync(join(req.workDir, "junk.txt"), "x");
        mkdirSync(join(req.workDir, "ignored"), { recursive: true });
        writeFileSync(join(req.workDir, "ignored", "cache"), "kept");
        return {};
      },
    });
    expect((await run()).status).toBe("review");
    expect(read(worktree, "greet.js")).toBe("export const greet = () => 'hi';\n");
    expect(existsSync(join(worktree, "junk.txt"))).toBe(false);
    expect(read(worktree, "ignored/cache")).toBe("kept");
    expect(read(runDir, "PROGRESS.md")).toContain("Tequio put it back to the implemented commit");
  });

  it("requires a code card's Verify to report the tests it ran", async () => {
    const { board, run } = setup({ verify: (req) => ({ output: { ...defaultFakeOutput(req), tests: undefined } }) });
    expect((await run()).status).toBe("failed");
    expect(fm(board).error).toMatch(/verify did not report the tests it ran/);
  });

  it("waits when the agent tries an outward action; the answer resumes the session without it", async () => {
    const t = setup({
      implement: { outcome: "blocked", blocked: { command: "git push origin HEAD", reason: "git push sends commits to a remote" } },
      "implement@resume": writeGreet,
    });
    const first = await t.run();
    expect(first).toMatchObject({ status: "waiting", waitingFor: "answer" });
    expect(first.question).toMatch(/^Stopped before an outward action: `git push origin HEAD` \(git push sends commits to a remote\)/);
    expect(loadState(t.runDir)!.pending).toMatchObject({ kind: "answer", reason: "blocked", stage: "implement" });
    expect(cardView(t.board, DEFAULT_CONFIG, readCard(t.board.findCardPath("7"))).answerKind).toBe("blocked");
    expect(read(t.runDir, "PROGRESS.md")).toContain("· implement · blocked");

    answer(t.ctx(), "7", "Don't push; just finish the change.");
    expect((await t.run()).status).toBe("review");
    const resumed = t.fake.requests.find((r) => r.resume)!;
    expect(resumed.resume!.message).toContain("Tequio stopped this before it ran: git push origin HEAD (git push sends commits to a remote)");
    expect(resumed.resume!.message).toContain("Don't push; just finish the change.");
  });

  it("lets a stopped card be cancelled instead of answered", async () => {
    const t = setup({ implement: [{ outcome: "blocked", blocked: { command: "gh pr create", reason: "gh talks to a remote service" } }, {}] });
    await t.run();
    expect(cancel(t.ctx(), "7")).toMatch(/cancelled/);
    expect(fm(t.board)).toMatchObject({ status: "failed", error: "Cancelled by you." });
    retry(t.ctx(), "7");
    expect((await t.run()).status).toBe("review");
    expect(t.fake.requests.filter((r) => r.stage === "implement").at(-1)!.resume).toBeUndefined();
  });

  it("waits when the worktree leaves the card's branch", async () => {
    const t = setup({
      implement: (req) => {
        writeGreet(req);
        g(req.workDir, "switch", "-q", "-c", "elsewhere");
        return {};
      },
      "implement@resume": {},
    });
    const first = await t.run();
    expect(first).toMatchObject({ status: "waiting", waitingFor: "answer" });
    expect(first.question).toContain(`The worktree left branch ${BRANCH} (it is on elsewhere)`);
    expect(loadState(t.runDir)!.pending).toMatchObject({ reason: "branch" });
    expect(g(t.repo, "log", "--format=%s", BRANCH)).toBe("init"); // nothing committed to the wrong branch

    g(t.worktree, "switch", "-q", BRANCH);
    answer(t.ctx(), "7", "Switched it back.");
    expect((await t.run()).status).toBe("review");
    expect(g(t.repo, "show", "--name-only", "--format=", BRANCH)).toBe("greet.js");
  });

  it("removes the worktree at Done and keeps the branch", async () => {
    const t = setup();
    await t.run();
    expect(approve(t.ctx(), "7")).toBe(`Card 0007 is done. Branch ${BRANCH} is ready to merge.`);
    expect(fm(t.board).status).toBe("done");
    expect(existsSync(t.worktree)).toBe(false);
    expect(g(t.repo, "worktree", "list")).not.toContain(t.worktree);
    expect(g(t.repo, "log", "-1", "--format=%s", BRANCH)).toBe("0007: Add a greeting (implement attempt 1)");
    expect(read(t.runDir, "PROGRESS.md")).toContain(`Merge it with \`git -C ${t.repo} merge ${BRANCH}\``);
  });

  it("reset removes the worktree, keeps the work on a renamed branch, and starts a fresh branch", async () => {
    const t = setup();
    await t.run();
    const { message, branch } = reset(t.ctx(), "7");
    expect(branch).toMatch(/^tequio\/0007-add-a-greeting-reset-/);
    expect(message).toContain(`Its branch was kept as ${branch}.`);
    expect(existsSync(t.worktree)).toBe(false);
    expect(g(t.repo, "log", "-1", "--format=%s", branch!)).toBe("0007: Add a greeting (implement attempt 1)");

    expect((await t.run()).status).toBe("review");
    expect(g(t.repo, "log", "--format=%s", BRANCH).split("\n")).toHaveLength(2);
  });

  it("is picked up by the dispatcher", () => {
    const t = setup();
    expect(findWork({ board: t.board, config: DEFAULT_CONFIG })).toEqual([{ id: "0007", reason: "ready", needsBrowser: false }]);
  });

  it("goes to Review when the only failure is a push, which Tequio never does", async () => {
    const push = { criterion: "The branch is pushed to origin", pass: false, evidence: "Not pushed.", needs_person: { action: "push", todo: `git push origin ${BRANCH}` } };
    const tests = (exit_code: number) => [{ command: "npm test", exit_code, summary: exit_code ? "1 failed" : "all passed" }];
    const verify = (exit_code: number) => (req: StageRequest) => ({
      output: { ...defaultFakeOutput(req), verdict: "fail", criteria: [{ criterion: "greet() returns \"hi\"", pass: true, evidence: "ok" }, push], tests: tests(exit_code) },
    });
    const ok = setup({ verify: verify(0) });
    expect((await ok.run()).status).toBe("review");
    expect(ok.fake.requests.filter((r) => r.stage === "implement")).toHaveLength(1);
    expect(cardView(ok.board, DEFAULT_CONFIG, readCard(ok.board.findCardPath("7"))).leftForYou).toEqual([
      { criterion: "The branch is pushed to origin", action: "push", todo: `git push origin ${BRANCH}` },
    ]);

    // Failing tests are still a failure, so Implement retries.
    const failing = setup({ "verify#1": verify(1), "verify#2": verify(0) });
    expect((await failing.run()).status).toBe("review");
    expect(failing.fake.requests.filter((r) => r.stage === "implement")).toHaveLength(2);
  });
});

describe("git helpers", () => {
  it("commits without running hooks or signing", () => {
    const repo = makeRepo();
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\ntouch ran-hook\nexit 1\n");
    chmodSync(hook, 0o755);
    mkdirSync(join(repo, ".husky"));
    writeFileSync(join(repo, ".husky", "pre-commit"), "#!/bin/sh\ntouch ran-husky\nexit 1\n");
    chmodSync(join(repo, ".husky", "pre-commit"), 0o755);
    // --no-verify skips pre-commit but not post-commit; only turning hooks off stops this one.
    writeFileSync(join(repo, ".husky", "post-commit"), "#!/bin/sh\ntouch ran-post-commit\n");
    chmodSync(join(repo, ".husky", "post-commit"), 0o755);
    g(repo, "config", "core.hooksPath", ".husky");
    g(repo, "config", "commit.gpgsign", "true");
    g(repo, "config", "gpg.program", "/bin/false");

    writeFileSync(join(repo, "a.txt"), "a\n");
    const sha = commitAll(repo, "add a");
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(["ran-hook", "ran-husky", "ran-post-commit"].filter((f) => existsSync(join(repo, f)))).toEqual([]);
    expect(commitAll(repo, "nothing")).toBeNull();
  });

  it("restores tracked and untracked changes but keeps what it is told to", () => {
    const repo = makeRepo();
    const head = g(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "node_modules.txt"), "from setup");
    writeFileSync(join(repo, "README.md"), "changed");
    writeFileSync(join(repo, "new.txt"), "new");
    expect(restoreTo(repo, head, ["node_modules.txt"])).toEqual({ changed: true });
    expect(read(repo, "README.md")).toBe("# demo\n");
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
    expect(existsSync(join(repo, "node_modules.txt"))).toBe(true);
    expect(restoreTo(repo, head, ["node_modules.txt"])).toEqual({ changed: false });
  });

  it("fences the diff so code in it can't end the block", () => {
    const repo = makeRepo();
    const base = g(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "doc.md"), "````\ncode\n````\n");
    commitAll(repo, "doc");
    const md = branchSummary(repo, { branch: "main", base, repo });
    expect(md).toContain("`````diff\n");
    expect(md).toContain("- `");
  });
});
