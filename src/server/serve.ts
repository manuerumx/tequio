import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Dispatcher, type DispatcherEvents } from "../dispatcher.js";
import type { RunnerDeps } from "../runner.js";
import { LiveConfig } from "../settings.js";
import { createApp } from "./app.js";
import { BoardWatcher } from "./events.js";
import { loadOrCreateToken } from "./security.js";

/** dist/web next to the compiled server, wherever Tequio runs from. */
export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../dist/web", import.meta.url));

export interface Served {
  url: string;
  port: number;
  stop(): Promise<void>;
}

/**
 * The board and the dispatcher in one process: the server's actions schedule
 * the dispatcher directly, and Cancel reaches running stages through their
 * request files.
 */
export async function startServer(opts: {
  deps: RunnerDeps;
  port: number;
  events?: DispatcherEvents;
  webRoot?: string;
  /** config.yaml as it changes; one is made from deps.config when not given. */
  live?: LiveConfig;
}): Promise<Served> {
  const { board } = opts.deps;
  const token = loadOrCreateToken(board);
  const live = opts.live ?? new LiveConfig(board.configPath, opts.deps.config, (message) => opts.events?.onError?.(null, new Error(message)));
  const dispatcher = new Dispatcher(opts.deps, opts.events, { config: () => live.get() });
  const watcher = new BoardWatcher(board);
  let port = opts.port;

  await dispatcher.start(); // takes the board lock first: one dispatcher (and board server) per board
  try {
    await watcher.start();
    const app = createApp({
      board,
      config: () => live.get(),
      configError: () => live.error,
      token,
      port: () => port,
      watcher,
      onChange: () => dispatcher.schedule(),
      webRoot: opts.webRoot ?? DEFAULT_WEB_ROOT,
      getExecutor: opts.deps.getExecutor,
    });
    const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const s = serve({ fetch: app.fetch, port: opts.port, hostname: "127.0.0.1" }, (info: AddressInfo) => {
        port = info.port;
        resolve(s);
      });
      s.once("error", reject);
    });
    return {
      url: `http://127.0.0.1:${port}/?token=${token}`,
      port,
      stop: async () => {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          (server as { closeAllConnections?: () => void }).closeAllConnections?.(); // SSE streams stay open otherwise
        });
        await watcher.close();
        await dispatcher.stop();
      },
    };
  } catch (err) {
    await watcher.close();
    await dispatcher.stop();
    throw err;
  }
}
