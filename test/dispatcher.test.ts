import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCard, updateCard } from "../src/card.js";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { Dispatcher, findWork } from "../src/dispatcher.js";
import { FakeExecutor, type FakeScript } from "../src/executors/fake.js";
import { runCard, type RunnerDeps } from "../src/runner.js";
import { loadState } from "../src/state.js";
import { PRD_CARD, tempBoard, writeCard } from "./helpers.js";

const NO_GATE = PRD_CARD.replace("gate_plan: true", "gate_plan: false");
const cardText = (id: string, status = "ready") =>
  NO_GATE.replace("id: 0007", `id: "${id}"`).replace("status: ready", `status: ${status}`);

function setup(script: FakeScript = {}, config: Partial<Config> = {}) {
  const board = tempBoard();
  const fake = new FakeExecutor(script);
  const deps: RunnerDeps = { board, config: { ...DEFAULT_CONFIG, ...config }, getExecutor: () => fake };
  const add = (id: string, status = "ready") => writeCard(board, cardText(id, status), `${id}-card-${id}.card.md`);
  return { board, fake, deps, add };
}

const dispatchers: Dispatcher[] = [];
afterEach(async () => {
  await Promise.all(dispatchers.splice(0).map((d) => d.stop()));
});

function dispatcher(deps: RunnerDeps, opts: ConstructorParameters<typeof Dispatcher>[2] = {}) {
  const d = new Dispatcher(deps, {}, { watch: false, debounceMs: 5, rescanMs: 60_000, ...opts });
  dispatchers.push(d);
  return d;
}

describe("findWork", () => {
  it("lists unlocked in-progress cards first, then ready cards by id", () => {
    const t = setup();
    t.add("0003");
    t.add("0001");
    t.add("0002", "in_progress");
    t.add("0004", "review");
    t.add("0005", "in_progress");
    mkdirSync(t.board.runDir("0005"), { recursive: true });
    writeFileSync(join(t.board.runDir("0005"), ".lock"), String(process.ppid)); // running elsewhere
    expect(findWork(t.deps)).toEqual([
      { id: "0002", reason: "continue", needsBrowser: false },
      { id: "0001", reason: "ready", needsBrowser: false },
      { id: "0003", reason: "ready", needsBrowser: false },
    ]);
  });

  it("queues a budget-stopped card once its budget is raised in the file", async () => {
    const t = setup({ research: { outcome: "budget_exhausted", costUsd: 5 } });
    const path = t.add("0001");
    await runCard(t.deps, "1");
    expect(findWork(t.deps)).toEqual([]);
    const raised = readCard(path);
    writeFileSync(path, `---\n${raised.frontmatter.replace("max_usd: 5", "max_usd: 9")}\n---\n${raised.body}`);
    expect(findWork(t.deps)).toEqual([{ id: "0001", reason: "continue", needsBrowser: false }]);
    expect(loadState(t.board.runDir("0001"))!.next).toMatchObject({ stage: "research", resume: { sessionId: "fake-session-1" } });
  });

  it("reports unreadable cards and keeps going", () => {
    const t = setup();
    t.add("0001");
    writeFileSync(join(t.board.cardsDir, "0002-broken.card.md"), "no frontmatter");
    const errors: string[] = [];
    expect(findWork(t.deps, (p) => errors.push(p))).toEqual([{ id: "0001", reason: "ready", needsBrowser: false }]);
    expect(errors).toEqual([join(t.board.cardsDir, "0002-broken.card.md")]);
  });
});

describe("Dispatcher", () => {
  it("runs ready cards one at a time, oldest first", async () => {
    const t = setup();
    t.add("0002");
    t.add("0001");
    const d = dispatcher(t.deps);
    await d.start();
    expect(d.runningIds).toEqual(["0001"]);
    await vi.waitFor(() => expect(readCard(t.board.findCardPath("2")).fm.status).toBe("review"));
    expect(t.fake.requests.map((r) => r.cardId)).toEqual(["0001", "0001", "0001", "0001", "0002", "0002", "0002", "0002"]);
  });

  it("allows only one dispatcher per board", async () => {
    const t = setup();
    await dispatcher(t.deps).start();
    await expect(dispatcher(t.deps).start()).rejects.toThrow(/A dispatcher for this board is already running/);
  });

  it("picks up a card that becomes ready while it watches", async () => {
    const t = setup();
    const d = dispatcher(t.deps, { watch: true, debounceMs: 20 });
    await d.start();
    const path = t.add("0001", "backlog");
    await new Promise((r) => setTimeout(r, 100));
    expect(readCard(path).fm.status).toBe("backlog");
    updateCard(path, { status: "ready" });
    await vi.waitFor(() => expect(readCard(path).fm.status).toBe("review"), { timeout: 5000 });
  });

  it("pauses running stages on stop so the next start resumes them", async () => {
    const t = setup({
      research: [
        (req) =>
          new Promise((resolve) => {
            req.signal.addEventListener("abort", () => resolve({}));
          }),
        {},
      ],
    });
    const path = t.add("0001");
    const d = dispatcher(t.deps);
    await d.start();
    await vi.waitFor(() => expect(t.fake.requests).toHaveLength(1));
    await d.stop();
    expect(readCard(path).fm.status).toBe("in_progress");

    const again = dispatcher(t.deps);
    await again.start();
    await vi.waitFor(() => expect(readCard(path).fm.status).toBe("review"));
    expect(t.fake.requests[1]!.resume).toMatchObject({ sessionId: "fake-session-1" });
  });
});
