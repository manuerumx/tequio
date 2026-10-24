/**
 * The browser for browse and mixed cards: Playwright MCP driving your
 * installed Chrome with a profile only Tequio uses. One card holds the
 * browser at a time (a profile can only be open in one Chrome), and cards
 * also wait while you have the profile open with `tequio browser`.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { passthroughEnv } from "./auth.js";
import type { Board } from "./board.js";
import type { CardFrontmatter } from "./card.js";
import type { Config } from "./config.js";
import { acquireLock, processAlive } from "./fsutil.js";
import { recoveryStep } from "./runner.js";
import { STAGE_DEFINITIONS } from "./stages/definitions.js";
import { loadState } from "./state.js";
import { TequioError } from "./types.js";

/** The MCP server's name; its tools are mcp__browser__<tool>. */
export const BROWSER_SERVER = "browser";

/** Reading and navigating. Clicks are here so Verify can open what it checks; the stop rules still apply. */
const READ_TOOLS = [
  "browser_navigate",
  "browser_navigate_back",
  "browser_tabs",
  "browser_wait_for",
  "browser_close",
  "browser_snapshot",
  "browser_find",
  "browser_take_screenshot",
  "browser_console_messages",
  "browser_network_requests",
  "browser_click",
  "browser_hover",
];
/** Filling in pages. */
const INPUT_TOOLS = ["browser_type", "browser_press_key", "browser_select_option", "browser_fill_form", "browser_drag", "browser_handle_dialog"];
/**
 * Never offered: they run JavaScript (which could submit a form behind the
 * stop rules), hand local files to a page, or change the browser itself.
 */
const NEVER = [
  "browser_evaluate",
  "browser_run_code_unsafe",
  "browser_file_upload",
  "browser_drop",
  "browser_resize",
  "browser_emulate_media",
  "browser_network_request",
];

export type BrowserMode = "browse" | "read";

const full = (tools: string[]) => tools.map((t) => `mcp__${BROWSER_SERVER}__${t}`);

/** The browser tools a stage gets, as SDK tool names. */
export function browserTools(mode: BrowserMode): string[] {
  return full(mode === "browse" ? [...READ_TOOLS, ...INPUT_TOOLS] : READ_TOOLS);
}

/** Every known browser tool the stage does not get, hidden from the session. */
export function hiddenBrowserTools(mode: BrowserMode): string[] {
  return full(mode === "browse" ? NEVER : [...INPUT_TOOLS, ...NEVER]);
}

/** Where the Playwright MCP command line lives (the package exports only "." and package.json). */
export function playwrightMcpCli(): string {
  return join(dirname(createRequire(import.meta.url).resolve("@playwright/mcp/package.json")), "cli.js");
}

export interface BrowserLaunch {
  profileDir: string;
  /** Screenshots and saved snapshots land here (runs/<id>/browser). */
  outputDir: string;
  headless: boolean;
  channel: string;
}

/** The stdio MCP server for one stage. It runs with the clean environment: no API key. */
export function browserMcpServer(launch: BrowserLaunch): { type: "stdio"; command: string; args: string[]; env: Record<string, string> } {
  return {
    type: "stdio",
    command: process.execPath,
    args: [
      playwrightMcpCli(),
      "--browser",
      launch.channel,
      "--user-data-dir",
      launch.profileDir,
      "--output-dir",
      launch.outputDir,
      "--block-service-workers",
      ...(launch.headless ? ["--headless"] : []),
    ],
    env: passthroughEnv(),
  };
}

/**
 * The pid of a live Chrome using the profile, or null. Chrome keeps a
 * SingletonLock symlink to "<host>-<pid>" while it runs and can leave it
 * behind when killed, so only a live pid counts.
 */
export function profileInUse(profileDir: string): number | null {
  const lock = join(profileDir, "SingletonLock");
  try {
    if (!lstatSync(lock).isSymbolicLink()) return null;
    const pid = Number(readlinkSync(lock).split("-").pop());
    return Number.isInteger(pid) && pid > 0 && processAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function browserLockPath(board: Board): string {
  return join(board.root, "browser.lock");
}

/** Who has the browser now: a card's stage, you (`tequio browser`), or nobody. */
export function browserHolder(board: Board): string | null {
  const lock = browserLockPath(board);
  if (existsSync(lock)) {
    const [pid, card] = readFileSync(lock, "utf8").split("\n");
    if (processAlive(Number.parseInt(pid ?? "", 10))) return card ? `card ${card}` : "another Tequio process";
  }
  return profileInUse(board.browserProfileDir) ? "you (Tequio's browser profile is open)" : null;
}

/** Take the browser for a card's stage, or say who has it. */
export function takeBrowser(board: Board, cardId: string): { release: () => void } | { busy: string } {
  const holder = browserHolder(board);
  if (holder) return { busy: holder };
  try {
    return { release: acquireLock(browserLockPath(board), "The browser", cardId) };
  } catch {
    return { busy: browserHolder(board) ?? "another card" };
  }
}

/** Whether the card's next stage uses the browser (for the dispatcher and the board). */
export function nextStageNeedsBrowser(board: Board, fm: CardFrontmatter): boolean {
  if (fm.type !== "browse" && fm.type !== "mixed") return false;
  if (fm.status === "ready") return usesBrowser(fm, "research");
  if (fm.status !== "in_progress") return false;
  let state = null;
  try {
    state = loadState(board.runDir(fm.id));
  } catch {
    return false;
  }
  const step = state?.next ?? (state ? recoveryStep(state, fm) : { stage: fm.stage ?? "research" });
  return usesBrowser(fm, step.stage);
}

function usesBrowser(fm: CardFrontmatter, stage: keyof typeof STAGE_DEFINITIONS): boolean {
  return STAGE_DEFINITIONS[stage].capabilities(fm.type).some((c) => c === "browser" || c === "browser_read");
}

const APPS: Record<string, string> = { chrome: "Google Chrome", msedge: "Microsoft Edge" };

/**
 * `tequio browser`: open Chrome on Tequio's profile so you can sign in to the
 * sites cards need. Cards wait while it is open.
 */
export function openBrowserProfile(board: Board, config: Config, open: typeof spawn = spawn): string {
  const holder = browserHolder(board);
  if (holder) throw new TequioError(`The browser profile is in use by ${holder}. Try again when it is free.`);
  const app = APPS[config.browser.channel];
  if (!app) throw new TequioError(`tequio browser opens Chrome or Edge; browser.channel is ${config.browser.channel}.`);
  const child = open(
    "open",
    ["-na", app, "--args", `--user-data-dir=${board.browserProfileDir}`, "--no-first-run", "--no-default-browser-check"],
    { stdio: "ignore", detached: true },
  );
  child.unref();
  return `Opened ${app} with Tequio's browser profile (${board.browserProfileDir}). Sign in to the sites your cards need, then quit that window; browser cards wait until it is closed.`;
}
