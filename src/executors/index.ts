import { loadApiKey } from "../auth.js";
import type { Board } from "../board.js";
import { TequioError, type ExecutorName } from "../types.js";
import { ClaudeExecutor } from "./claude.js";
import { FakeExecutor } from "./fake.js";
import type { Executor } from "./types.js";

/**
 * Executors by name, created on first use. `forced` runs every stage on one
 * executor (the CLI's --executor fake for free dry runs).
 */
export function makeExecutors(board: Board, forced?: ExecutorName): (name: ExecutorName) => Executor {
  const cache = new Map<ExecutorName, Executor>();
  return (requested) => {
    const name = forced ?? requested;
    let executor = cache.get(name);
    if (!executor) {
      if (name === "claude") executor = new ClaudeExecutor({ apiKey: loadApiKey(), agentConfigDir: board.agentConfigDir });
      else if (name === "fake") executor = new FakeExecutor({}, { delayMs: Number(process.env.TEQUIO_FAKE_DELAY_MS) || 0 });
      else throw new TequioError("The OpenCode executor arrives in Milestone 6.");
      cache.set(name, executor);
    }
    return executor;
  };
}
