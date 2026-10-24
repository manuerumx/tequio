import { readFileSync, existsSync } from "node:fs";
import YAML from "yaml";
import { z } from "zod";
import { setFrontmatterScalar } from "./card.js";
import { EXECUTOR_NAMES, STAGES, TequioError, type Stage } from "./types.js";

const StageConfigSchema = z.object({
  executor: z.enum(EXECUTOR_NAMES),
  model: z.string().min(1),
});
export type StageConfig = z.infer<typeof StageConfigSchema>;

export const BudgetSchema = z.object({
  max_turns: z.number().int().positive(),
  max_usd: z.number().positive(),
});
export type Budget = z.infer<typeof BudgetSchema>;

/** A repo code cards may work in: a path, or a path with commands Tequio runs for it. */
const RepoEntrySchema = z.strictObject({
  path: z.string().min(1),
  /** Run by Tequio in each new worktree, before any agent edits (e.g. `npm ci`). */
  setup: z.string().min(1).optional(),
  /** The command Verify must run (e.g. `npm test`). */
  test: z.string().min(1).optional(),
  /** Let Tequio push a card's branch and open a draft pull request with gh, when you ask at Review. */
  pr: z
    .union([
      z.literal(true),
      z.strictObject({
        /** The git remote to push to (default origin). */
        remote: z.string().min(1).optional(),
        /** The branch the PR targets (default: the repo's default branch on GitHub). */
        base: z.string().min(1).optional(),
      }),
    ])
    .optional(),
});

export const ConfigSchema = z.object({
  version: z.literal(1),
  gates: z.object({ plan: z.boolean() }),
  budget: BudgetSchema,
  concurrency: z.number().int().positive(),
  verify: z.object({ max_retries: z.number().int().min(0) }),
  stages: z.object({
    research: StageConfigSchema,
    plan: StageConfigSchema,
    implement: StageConfigSchema,
    verify: StageConfigSchema,
  }),
  repos: z.object({ allow: z.array(z.union([z.string().min(1), RepoEntrySchema])) }),
  opencode: z.object({
    /** Models OpenCode stages may use, as "opencode/<id>"; anything else is refused. */
    models: z.array(z.string().regex(/^opencode\/[\w.-]+$/, 'must look like "opencode/<model-id>"')),
  }),
  browser: z.object({
    /** false: a Chrome window you can watch and step into. */
    headless: z.boolean(),
    channel: z.enum(["chrome", "msedge"]),
  }),
  notes: z.object({ vault: z.string().nullable() }),
});
export type Config = z.infer<typeof ConfigSchema>;

/** Claude models offered on the Settings page; config.yaml may name any other. */
export const CLAUDE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1"];

export const DEFAULT_CONFIG: Config = {
  version: 1,
  gates: { plan: true },
  budget: { max_turns: 60, max_usd: 5 },
  concurrency: 1,
  verify: { max_retries: 2 },
  stages: {
    research: { executor: "claude", model: "claude-sonnet-5-5" },
    plan: { executor: "claude", model: "claude-opus-5-5" },
    implement: { executor: "claude", model: "claude-opus-5-5" },
    verify: { executor: "claude", model: "claude-sonnet-5-5" },
  },
  repos: { allow: [] },
  opencode: {
    models: ["opencode/glm-5.3-flash-free", "opencode/deepseek-v4.1-flash-free", "opencode/big-pickle", "opencode/mimo-v2.6-flash-free"],
  },
  browser: { headless: false, channel: "chrome" },
  notes: { vault: null },
};

/** Written by `tequio init`. Kept in sync with DEFAULT_CONFIG by a test. */
export const CONFIG_TEMPLATE = `# Tequio board configuration
version: 1

gates:
  plan: true                # pause for plan approval (enforced from Milestone 2)

budget:                     # per-card defaults; a card's own budget overrides these
  max_turns: 60
  max_usd: 5

concurrency: 1              # cards running at once

verify:
  max_retries: 2            # Implement retries after a failed Verify, then Waiting

stages:                     # executor and model per stage; cards may override
  research:  { executor: claude, model: claude-sonnet-5-5 }
  plan:      { executor: claude, model: claude-opus-5-5 }
  implement: { executor: claude, model: claude-opus-5-5 }
  verify:    { executor: claude, model: claude-sonnet-5-5 }

repos:                      # code cards may only use repos listed here
  allow: []                 # a path, or { path: ~/src/app, setup: npm ci, test: npm test, pr: true }

opencode:                   # experiment: free OpenCode models for stages that only read and search
  models:                   # allowed models; a card picks one with stages: { research: { executor: opencode, model: ... } }
    - opencode/glm-5.3-flash-free       # no training on prompts, zero retention
    - opencode/deepseek-v4.1-flash-free # no training on prompts, zero retention
    - opencode/big-pickle               # free period: prompts may be used to improve the model
    - opencode/mimo-v2.6-flash-free     # free period: prompts may be used to improve the model

browser:                    # browse and mixed cards; one card uses the browser at a time
  headless: false           # true hides the window
  channel: chrome           # chrome | msedge (installed); profile in .board/browser-profile

notes:
  vault: null               # Obsidian vault path for finished research cards
`;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Merge `override` into `base`; objects merge recursively, everything else replaces. */
export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = key in out ? deepMerge(out[key], value) : value;
  }
  return out as T;
}

export function formatZodError(prefix: string, error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const where = issue.path.length ? issue.path.join(".") : "(root)";
    return `  ${where}: ${issue.message}`;
  });
  return `${prefix}\n${lines.join("\n")}`;
}

export function parseConfig(text: string, source = "config.yaml"): Config {
  let raw: unknown;
  try {
    raw = YAML.parse(text) ?? {};
  } catch (err) {
    throw new TequioError(`${source}: invalid YAML: ${(err as Error).message}`);
  }
  if (!isPlainObject(raw)) throw new TequioError(`${source}: expected a mapping at the top level`);
  const result = ConfigSchema.safeParse(deepMerge(DEFAULT_CONFIG, raw));
  if (!result.success) throw new TequioError(formatZodError(`${source} is invalid:`, result.error));
  const problems = STAGES.flatMap((stage) => opencodeStageProblem(result.data, stage, result.data.stages[stage]) ?? []);
  if (problems.length) throw new TequioError(`${source} is invalid:\n${problems.map((p) => `  stages.${p}`).join("\n")}`);
  return result.data;
}

/**
 * Why a stage can't run on OpenCode with this model, or null: only models on
 * opencode.models. (Which card types a stage may run for is checked when it
 * runs: never with the browser, and the shell only in Implement.)
 */
export function opencodeStageProblem(config: Config, stage: Stage, stageConfig: { executor: string; model: string }): string | null {
  if (stageConfig.executor !== "opencode") return null;
  if (!config.opencode.models.includes(stageConfig.model)) {
    return `${stage}: ${stageConfig.model} is not on opencode.models (allowed: ${config.opencode.models.join(", ") || "none"}).`;
  }
  return null;
}

export function loadConfig(path: string): Config {
  if (!existsSync(path)) {
    throw new TequioError(`No config at ${path}. Run \`tequio init\` first.`);
  }
  return parseConfig(readFileSync(path, "utf8"), path);
}

/**
 * Set notes.vault in config.yaml text, changing only that line when it is
 * written the usual way (as in CONFIG_TEMPLATE), so comments stay put.
 */
export function setVaultInConfig(text: string, vault: string): string {
  const lines = text.split("\n");
  const notes = lines.findIndex((l) => /^notes:\s*(#.*)?$/.test(l));
  if (notes !== -1) {
    for (let i = notes + 1; i < lines.length && /^(\s|$)/.test(lines[i]!); i++) {
      const m = /^(\s+)vault:(.*)$/.exec(lines[i]!);
      if (!m) continue;
      const updated = setFrontmatterScalar(`vault:${m[2]}`, "vault", vault);
      if (updated === null) break;
      lines[i] = `${m[1]}${updated}`;
      return lines.join("\n");
    }
  }
  const doc = YAML.parseDocument(text);
  doc.setIn(["notes", "vault"], vault);
  return doc.toString();
}
