/**
 * Board-wide settings from the web board. config.yaml stays the one source
 * of truth: a save changes only the keys it edits (comments and layout
 * stay), checks the whole file the way the CLI loads it, and is refused when
 * the file changed since the page read it, so a hand edit is never lost.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import YAML, { isMap, isScalar, isSeq, type Document, type Node } from "yaml";
import { z } from "zod";
import type { Board } from "./board.js";
import { boardBaseDir, resolveRepoPath } from "./code.js";
import { CLAUDE_MODELS, parseConfig, type Config } from "./config.js";
import { atomicWrite } from "./fsutil.js";
import { repoInfo } from "./git.js";
import { expandHome } from "./publish.js";
import type { SettingsResponse, SettingsSection, SettingsValues } from "./shared/api-types.js";
import { EXECUTOR_NAMES, STAGES, TequioError } from "./types.js";

export const SETTINGS_SECTIONS = ["general", "stages", "repos", "opencode", "browser", "notes"] as const satisfies readonly SettingsSection[];

const version = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function settingsValues(config: Config): SettingsValues {
  return {
    general: {
      planGate: config.gates.plan,
      maxTurns: config.budget.max_turns,
      maxUsd: config.budget.max_usd,
      concurrency: config.concurrency,
      verifyRetries: config.verify.max_retries,
    },
    stages: Object.fromEntries(STAGES.map((s) => [s, { ...config.stages[s] }])) as SettingsValues["stages"],
    repos: config.repos.allow.map((entry) => {
      const e = typeof entry === "string" ? { path: entry } : entry;
      const pr = "pr" in e && e.pr ? (e.pr === true ? { remote: null, base: null } : { remote: e.pr.remote ?? null, base: e.pr.base ?? null }) : null;
      return { path: e.path, setup: ("setup" in e && e.setup) || null, test: ("test" in e && e.test) || null, pr };
    }),
    opencode: { models: [...config.opencode.models] },
    browser: { ...config.browser },
    notes: { vault: config.notes.vault },
  };
}

export function readSettings(board: Board): SettingsResponse {
  const text = readFileSync(board.configPath, "utf8");
  return { version: version(text), path: board.configPath, values: settingsValues(parseConfig(text, board.configPath)), claudeModels: CLAUDE_MODELS };
}

const text = z.string().trim();
const optionalText = text.transform((s) => s || null).nullable();
const SectionSchemas = {
  general: z.strictObject({
    planGate: z.boolean(),
    maxTurns: z.number().int().positive(),
    maxUsd: z.number().positive(),
    concurrency: z.number().int().positive(),
    verifyRetries: z.number().int().min(0),
  }),
  stages: (() => {
    const stage = z.strictObject({ executor: z.enum(EXECUTOR_NAMES), model: text.min(1) });
    return z.strictObject({ research: stage, plan: stage, implement: stage, verify: stage });
  })(),
  repos: z.array(
    z.strictObject({
      path: text.min(1),
      setup: optionalText,
      test: optionalText,
      pr: z.strictObject({ remote: optionalText, base: optionalText }).nullable(),
    }),
  ),
  opencode: z.strictObject({ models: z.array(text.min(1)) }),
  browser: z.strictObject({ headless: z.boolean(), channel: z.enum(["chrome", "msedge"]) }),
  notes: z.strictObject({ vault: optionalText }),
} satisfies Record<SettingsSection, z.ZodType>;

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** A value as YAML writes it on one line: strings quoted only when they must be, maps and lists in flow style. */
function inline(value: unknown): string {
  if (value === null) return "null";
  const doc = new YAML.Document(value);
  if (isMap(doc.contents) || isSeq(doc.contents)) doc.contents.flow = true;
  return doc.toString({ lineWidth: 0 }).trimEnd();
}

/**
 * Edits config.yaml's text directly, at the source ranges the parser
 * reports, so everything around a changed value (comments, their alignment,
 * blank lines, key order) stays byte for byte. Shapes it doesn't expect (a
 * key missing from a hand-written file) fall back to the YAML library, which
 * may reflow the file.
 */
class ConfigEditor {
  private readonly doc: Document;
  private readonly edits: Edit[] = [];
  private readonly fallback: { path: string[]; value: unknown }[] = [];

  constructor(private readonly src: string) {
    this.doc = YAML.parseDocument(src);
  }

  private lineStart(pos: number): number {
    return this.src.lastIndexOf("\n", pos - 1) + 1;
  }

  private lineEnd(pos: number): number {
    const i = this.src.indexOf("\n", pos);
    return i === -1 ? this.src.length : i;
  }

  /** ` []` after a key's colon, taking the place of spaces before a comment so the comment doesn't move. */
  private emptyListAfter(colon: number): Edit {
    const spaces = /^ */.exec(this.src.slice(colon + 1))![0].length;
    const comment = this.src[colon + 1 + spaces] === "#";
    return { start: colon + 1, end: comment && spaces >= 4 ? colon + 4 : colon + 1, text: " []" };
  }

  scalar(path: string[], value: string | number | boolean | null): void {
    const node = this.doc.getIn(path, true);
    if (!isScalar(node) || !node.range || this.src.slice(node.range[0], node.range[1]).includes("\n")) {
      this.fallback.push({ path, value });
      return;
    }
    if (node.value === value) return;
    const [start, end] = node.range;
    // An empty value (`vault:`) has no text of its own: keep a space after the colon.
    const text = start === end && this.src[start - 1] === ":" ? ` ${inline(value)}` : inline(value);
    this.edits.push({ start, end, text });
  }

  /** Replace a list, keeping the lines of items that didn't change (and their comments). */
  list(path: string[], items: unknown[]): void {
    const parent = path.length > 1 ? this.doc.getIn(path.slice(0, -1), true) : this.doc.contents;
    const pair = isMap(parent) ? parent.items.find((p) => isScalar(p.key) && p.key.value === path.at(-1)) : undefined;
    const key = pair?.key;
    const value = pair?.value as Node | null | undefined;
    if (!isScalar(key) || !key.range) {
      this.fallback.push({ path, value: items });
      return;
    }
    const colon = this.src.indexOf(":", key.range[1]);
    const indent = " ".repeat(key.range[0] - this.lineStart(key.range[0]) + 2);
    const fresh = (item: unknown) => `${indent}- ${inline(item)}`;

    if (isSeq(value) && !value.flow && value.items.length > 0 && value.range) {
      const nodes = value.items as (Node & { range: [number, number, number]; toJSON(): unknown })[];
      const kept = new Map(nodes.map((n) => [JSON.stringify(n.toJSON()), this.src.slice(this.lineStart(n.range[0]), this.lineEnd(n.range[1]))]));
      const start = this.lineStart(nodes[0]!.range[0]);
      const end = this.lineEnd(nodes.at(-1)!.range[1]);
      if (items.length) {
        this.edits.push({ start, end, text: items.map((item) => kept.get(JSON.stringify(item)) ?? fresh(item)).join("\n") });
      } else {
        this.edits.push({ start, end: this.src[end] === "\n" ? end + 1 : end, text: "" });
        this.edits.push(this.emptyListAfter(colon));
      }
      return;
    }
    const empty = value === null || value === undefined || (isScalar(value) && value.value === null);
    if (!empty && !(isSeq(value) && value.flow)) {
      this.fallback.push({ path, value: items });
      return;
    }
    const range = (value as { range?: [number, number, number] } | null)?.range;
    if (!items.length) {
      if (range && range[0] !== range[1]) this.edits.push({ start: range[0], end: range[1], text: "[]" });
      else this.edits.push(this.emptyListAfter(colon));
      return;
    }
    // `allow: []   # comment` becomes `allow:     # comment` (same column) with the items on the lines below.
    if (range && range[0] !== range[1]) this.edits.push({ start: range[0], end: range[1], text: " ".repeat(range[1] - range[0]) });
    const after = this.lineEnd(range ? range[1] : colon);
    this.edits.push({ start: after, end: after, text: `\n${items.map(fresh).join("\n")}` });
  }

  toString(): string {
    let out = this.src;
    for (const e of [...this.edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    if (!this.fallback.length) return out;
    const doc = YAML.parseDocument(out);
    for (const { path, value } of this.fallback) doc.setIn(path, value);
    return doc.toString();
  }
}

/** A repos.allow entry as config.yaml writes it: just the path when that's all there is. */
function repoEntry(r: z.infer<(typeof SectionSchemas)["repos"]>[number]): unknown {
  const pr = r.pr ? (r.pr.remote || r.pr.base ? { ...(r.pr.remote ? { remote: r.pr.remote } : {}), ...(r.pr.base ? { base: r.pr.base } : {}) } : true) : undefined;
  if (!r.setup && !r.test && !pr) return r.path;
  return { path: r.path, ...(r.setup ? { setup: r.setup } : {}), ...(r.test ? { test: r.test } : {}), ...(pr ? { pr } : {}) };
}

/** Checks parseConfig can't make: the repos and the vault must exist. */
function checkPaths(board: Board, section: SettingsSection, values: unknown): void {
  if (section === "repos") {
    const seen = new Set<string>();
    for (const r of values as { path: string }[]) {
      const abs = resolveRepoPath(r.path, boardBaseDir(board));
      if (seen.has(abs)) throw new TequioError(`${r.path} is listed twice.`);
      seen.add(abs);
      if (!existsSync(abs)) throw new TequioError(`${r.path} doesn't exist (${abs}).`);
      const info = repoInfo(abs);
      if ("problem" in info) throw new TequioError(`${r.path}: ${info.problem}.`);
    }
  }
  if (section === "notes") {
    const vault = (values as { vault: string | null }).vault;
    if (vault) {
      const abs = expandHome(vault);
      if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new TequioError(`${vault} is not a folder. Create it, or pick an existing vault.`);
    }
  }
}

/** Apply one section to config.yaml. Throws (and writes nothing) if it's stale or invalid. */
export function updateSettings(board: Board, section: string, input: unknown, expectedVersion: string): SettingsResponse {
  if (!(SETTINGS_SECTIONS as readonly string[]).includes(section)) throw new TequioError(`Unknown settings section ${section}.`);
  const sec = section as SettingsSection;
  const current = readFileSync(board.configPath, "utf8");
  if (version(current) !== expectedVersion) {
    throw new TequioError("config.yaml changed on disk since you opened Settings. Reload to see the current values; nothing was saved.");
  }
  const parsed = SectionSchemas[sec].safeParse(input);
  if (!parsed.success) {
    throw new TequioError(parsed.error.issues.map((i) => `${[sec, ...i.path].join(".")}: ${i.message}`).join("; "));
  }
  const v = parsed.data as never;
  checkPaths(board, sec, v);

  const edit = new ConfigEditor(current);
  switch (sec) {
    case "general": {
      const g = v as SettingsValues["general"];
      edit.scalar(["gates", "plan"], g.planGate);
      edit.scalar(["budget", "max_turns"], g.maxTurns);
      edit.scalar(["budget", "max_usd"], g.maxUsd);
      edit.scalar(["concurrency"], g.concurrency);
      edit.scalar(["verify", "max_retries"], g.verifyRetries);
      break;
    }
    case "stages":
      for (const stage of STAGES) {
        const s = (v as SettingsValues["stages"])[stage];
        edit.scalar(["stages", stage, "executor"], s.executor);
        edit.scalar(["stages", stage, "model"], s.model);
      }
      break;
    case "repos":
      edit.list(["repos", "allow"], (v as z.infer<(typeof SectionSchemas)["repos"]>).map(repoEntry));
      break;
    case "opencode":
      edit.list(["opencode", "models"], (v as SettingsValues["opencode"]).models);
      break;
    case "browser": {
      const b = v as SettingsValues["browser"];
      edit.scalar(["browser", "headless"], b.headless);
      edit.scalar(["browser", "channel"], b.channel);
      break;
    }
    case "notes":
      edit.scalar(["notes", "vault"], (v as SettingsValues["notes"]).vault);
      break;
  }
  const next = edit.toString();
  parseConfig(next, "config.yaml"); // the same checks the CLI makes; throws with the reasons
  if (next !== current) atomicWrite(board.configPath, next);
  return readSettings(board);
}

/**
 * config.yaml as long-running processes see it: re-read when the file
 * changes, and when a hand edit leaves it invalid, the last good settings
 * stay in use and `error` says what's wrong.
 */
export class LiveConfig {
  private text: string | null = null;
  private config: Config;
  private problem: string | null = null;

  constructor(
    private readonly path: string,
    initial: Config,
    /** Called once each time config.yaml becomes invalid in a new way. */
    private readonly onProblem?: (message: string) => void,
  ) {
    this.config = initial;
    try {
      this.text = readFileSync(path, "utf8");
    } catch {
      // read again on the next get()
    }
  }

  get(): Config {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      this.problem = `Can't read ${this.path}: ${(err as Error).message}`;
      return this.config;
    }
    if (text === this.text) return this.config;
    this.text = text;
    try {
      this.config = parseConfig(text, this.path);
      this.problem = null;
    } catch (err) {
      const message = (err as Error).message;
      if (message !== this.problem) this.onProblem?.(`${message}\nUsing the last good settings until it's fixed.`);
      this.problem = message;
    }
    return this.config;
  }

  /** What's wrong with config.yaml right now, or null. */
  get error(): string | null {
    this.get();
    return this.problem;
  }
}
