import { join } from "node:path";
import { loadApiKey } from "../auth.js";
import type { Board } from "../board.js";
import type { Config } from "../config.js";
import { TequioError, type ExecutorName } from "../types.js";
import { ClaudeExecutor } from "./claude.js";
import { FakeExecutor } from "./fake.js";
import { OpencodeExecutor } from "./opencode.js";
import type { Executor } from "./types.js";

/**
 * Executors by name, created on first use. `forced` runs every stage on one
 * executor (the CLI's --executor fake for free dry runs).
 */
export function makeExecutors(board: Board, forced?: ExecutorName, config?: Config | (() => Config)): (name: ExecutorName) => Executor {
  const current = () => (typeof config === "function" ? config() : (config ?? board.loadConfig()));
  const cache = new Map<ExecutorName, Executor>();
  return (requested) => {
    const name = forced ?? requested;
    let executor = cache.get(name);
    if (!executor) {
      if (name === "claude") executor = new ClaudeExecutor({ apiKey: loadApiKey(), agentConfigDir: board.agentConfigDir });
      else if (name === "fake") executor = new FakeExecutor({}, { delayMs: Number(process.env.TEQUIO_FAKE_DELAY_MS) || 0 });
      else if (name === "opencode") {
        executor = new OpencodeExecutor({ root: join(board.root, "opencode"), allowedModels: () => current().opencode.models });
      } else throw new TequioError(`Unknown executor ${name}.`);
      cache.set(name, executor);
    }
    return executor;
  };
}
