import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseDotenv } from "dotenv";
import { TequioError } from "./types.js";

export const KEY_VAR = "TEQUIO_ANTHROPIC_API_KEY";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Where a .env is looked for, in order: the current directory, then the Tequio checkout. */
export function envFileCandidates(cwd = process.cwd()): string[] {
  return [...new Set([join(cwd, ".env"), join(PACKAGE_ROOT, ".env")])];
}

/**
 * Load the dedicated agent key. Only TEQUIO_ANTHROPIC_API_KEY is read, from the
 * process environment or a .env file; a stray ANTHROPIC_API_KEY is ignored so
 * it can't change which account pays. The .env is parsed, not loaded, so it
 * never leaks into process.env.
 */
export function loadApiKey(opts: { parentEnv?: NodeJS.ProcessEnv; envFiles?: string[] } = {}): string {
  const fromEnv = opts.parentEnv?.[KEY_VAR] ?? process.env[KEY_VAR];
  if (fromEnv?.trim()) return fromEnv.trim();
  for (const file of opts.envFiles ?? envFileCandidates()) {
    if (!existsSync(file)) continue;
    const value = parseDotenv(readFileSync(file))[KEY_VAR];
    if (value?.trim()) return value.trim();
  }
  throw new TequioError(
    `No API key. Set ${KEY_VAR} in a git-ignored .env (see .env.example) or in the environment.`,
  );
}

/** Variables passed through from the parent process; everything else is dropped. */
const PASSTHROUGH = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM"] as const;

/** The parent's PATH, HOME, locale and the like, and nothing else: no keys, tokens or cloud settings. */
export function passthroughEnv(parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSTHROUGH) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * The complete environment for an agent session. The SDK replaces the child's
 * environment with this, so credentials that outrank ANTHROPIC_API_KEY
 * (ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_USE_BEDROCK/VERTEX/FOUNDRY, ...) and
 * CLAUDE_CODE_OAUTH_TOKEN never reach it. CLAUDE_CONFIG_DIR points at the
 * board's own directory so ~/.claude settings and its Keychain login are not used.
 */
export function buildAgentEnv(opts: {
  apiKey: string;
  agentConfigDir: string;
  parentEnv?: NodeJS.ProcessEnv;
  clientApp?: string;
}): Record<string, string> {
  const env = passthroughEnv(opts.parentEnv ?? process.env);
  env.ANTHROPIC_API_KEY = opts.apiKey;
  env.CLAUDE_CONFIG_DIR = opts.agentConfigDir;
  env.CLAUDE_AGENT_SDK_CLIENT_APP = opts.clientApp ?? "tequio/0.1.0";
  // Bundled skills and workflows otherwise still load (and fill the context) with settingSources: [].
  env.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS = "1";
  // Bash commands, hooks and other subprocesses get the environment without credentials (the key above included).
  env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
  return env;
}
