import { join } from "node:path";
import { watch, type FSWatcher } from "chokidar";
import { resumeIfBudgetRaised } from "./actions.js";
import { browserHolder, nextStageNeedsBrowser } from "./browser.js";
import { readCard } from "./card.js";
import type { Config } from "./config.js";
import { acquireLock, lockHeld } from "./fsutil.js";
import { runCard, type RunnerDeps, type RunSummary } from "./runner.js";

export type WorkReason = "continue" | "ready";

/**
 * Cards that can run now, in order: In-progress cards with no live run
 * (queued actions and crash recovery) first, then Ready cards, oldest
 * (lowest id) first. Waiting cards whose budget was raised are queued on
 * the way. Cards that fail to parse are skipped and reported. `needsBrowser`
 * marks cards whose next stage uses the browser, which only one card holds.
 */
export function findWork(deps: Pick<RunnerDeps, "board" | "config" | "now">, onError?: (path: string, err: Error) => void) {
  const work: { id: string; reason: WorkReason; needsBrowser: boolean }[] = [];
  const ready: { id: string; reason: WorkReason; needsBrowser: boolean }[] = [];
  for (const { id, path } of deps.board.cardFiles()) {
    try {
      let { fm } = readCard(path);
      if (fm.status === "waiting" && fm.waiting_for === "budget" && resumeIfBudgetRaised(deps, id)) {
        fm = readCard(path).fm;
      }
      const needsBrowser = nextStageNeedsBrowser(deps.board, fm);
      if (fm.status === "in_progress" && !lockHeld(join(deps.board.runDir(id), ".lock"))) work.push({ id, reason: "continue", needsBrowser });
      else if (fm.status === "ready") ready.push({ id, reason: "ready", needsBrowser });
    } catch (err) {
      onError?.(path, err as Error);
    }
  }
  return [...work, ...ready];
}

export interface DispatcherEvents {
  onStart?: (id: string, reason: WorkReason) => void;
  onFinish?: (summary: RunSummary) => void;
  onError?: (id: string | null, err: Error) => void;
}

/**
 * Long-running loop: watches the board and runs cards up to the configured
 * concurrency. Only one dispatcher may run per board.
 */
export class Dispatcher {
  private readonly running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private watcher?: FSWatcher;
  private interval?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private releaseBoard?: () => void;
  private stopping = false;

  constructor(
    private readonly deps: RunnerDeps,
    private readonly events: DispatcherEvents = {},
    private readonly opts: {
      rescanMs?: number;
      debounceMs?: number;
      watch?: boolean;
      /** The current config.yaml, read before each pick, so saved settings apply to the next stage started. */
      config?: () => Config;
    } = {},
  ) {}

  /** Start or skip cards once. Safe to call at any time; returns the ids started. */
  tick(): string[] {
    if (this.stopping) return [];
    const started: string[] = [];
    const reported = new Set<string>();
    const deps = this.opts.config ? { ...this.deps, config: this.opts.config() } : this.deps;
    const work = findWork(deps, (path, err) => {
      if (!reported.has(path)) this.events.onError?.(null, new Error(`${path}: ${err.message}`));
      reported.add(path);
    });
    // One card at a time holds the browser; others wait without taking a slot.
    let browserTaken = browserHolder(this.deps.board) !== null;
    for (const { id, reason, needsBrowser } of work) {
      if (this.running.size >= deps.config.concurrency) break;
      if (this.running.has(id)) continue;
      if (needsBrowser) {
        if (browserTaken) continue;
        browserTaken = true;
      }
      const controller = new AbortController();
      this.events.onStart?.(id, reason);
      const done = runCard(deps, id, { signal: controller.signal })
        .then((summary) => this.events.onFinish?.(summary))
        .catch((err: Error) => this.events.onError?.(id, err))
        .finally(() => {
          this.running.delete(id);
          this.schedule();
        });
      this.running.set(id, { controller, done });
      started.push(id);
    }
    return started;
  }

  /** Coalesce bursts of file events into one tick. */
  schedule(): void {
    if (this.stopping) return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.tick(), this.opts.debounceMs ?? 300);
  }

  async start(): Promise<void> {
    this.releaseBoard = acquireLock(join(this.deps.board.root, ".dispatcher.lock"), "A dispatcher for this board");
    if (this.opts.watch !== false) {
      this.watcher = watch(this.deps.board.cardsDir, { ignoreInitial: true, depth: 0 });
      this.watcher.on("all", () => this.schedule());
      await new Promise<void>((resolve) => this.watcher!.once("ready", () => resolve()));
    }
    // A rescan covers missed or merged file events.
    this.interval = setInterval(() => this.tick(), this.opts.rescanMs ?? 5000);
    this.tick();
  }

  get runningIds(): string[] {
    return [...this.running.keys()];
  }

  /** Stop picking work, interrupt running stages (they stay resumable) and wait for them. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.debounce);
    clearInterval(this.interval);
    await this.watcher?.close();
    for (const { controller } of this.running.values()) controller.abort();
    await Promise.all([...this.running.values()].map((r) => r.done));
    this.releaseBoard?.();
  }

  /** Wait until nothing is running (for tests). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.done));
  }
}
