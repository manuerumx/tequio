import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { atomicWrite } from "./fsutil.js";
import { CARD_BODY_TEMPLATE } from "./shared/templates.js";
import { formatZodError, type Budget, type Config, type StageConfig } from "./config.js";
import { CARD_TYPES, EXECUTOR_NAMES, STAGES, STATUSES, TequioError, WAITING_REASONS, type Stage } from "./types.js";

export const CARD_FILE_RE = /^(\d+)-[^/]*\.card\.md$/;

export function padId(id: string | number): string {
  return String(id).padStart(4, "0");
}

const CardFrontmatterSchema = z.object({
  // YAML reads `id: 0007` as the number 7, so accept both and normalize.
  id: z.union([z.string(), z.number().int()]).transform((v) => padId(v)),
  title: z.string().min(1),
  type: z.enum(CARD_TYPES),
  status: z.enum(STATUSES),
  stage: z.enum(STAGES).nullable().default(null),
  gate_plan: z.boolean().nullable().default(null),
  repo: z.string().nullable().default(null),
  budget: z
    .object({
      max_turns: z.number().int().positive().optional(),
      max_usd: z.number().positive().optional(),
    })
    .nullable()
    .default(null),
  cost_usd: z.number().min(0).default(0),
  turns: z.number().int().min(0).default(0),
  question: z.string().nullable().default(null),
  waiting_for: z.enum(WAITING_REASONS).nullable().default(null),
  error: z.string().nullable().default(null),
  stages: z
    .partialRecord(
      z.enum(STAGES),
      z.object({ executor: z.enum(EXECUTOR_NAMES).optional(), model: z.string().min(1).optional() }),
    )
    .nullable()
    .default(null),
});
export type CardFrontmatter = z.infer<typeof CardFrontmatterSchema>;

/**
 * Frontmatter fields Tequio may write. `budget`, `gate_plan`, `repo` and
 * `stages` are the person's, but the CLI and the board may set them on request. Everything else,
 * and the body, belongs to the person.
 */
export type CardPatch = Partial<
  Pick<CardFrontmatter, "status" | "stage" | "cost_usd" | "turns" | "question" | "waiting_for" | "error" | "budget" | "gate_plan" | "repo" | "stages">
>;
const PATCHABLE: readonly (keyof CardPatch)[] = [
  "status",
  "stage",
  "cost_usd",
  "turns",
  "question",
  "waiting_for",
  "error",
  "budget",
  "gate_plan",
  "repo",
  "stages",
];

export interface Card {
  path: string;
  fm: CardFrontmatter;
  /** Raw frontmatter text between the --- lines, without a trailing newline. */
  frontmatter: string;
  body: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)/;

export function parseCard(text: string, path: string): Card {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) throw new TequioError(`${path}: missing YAML frontmatter (--- ... ---) at the top`);
  const frontmatter = (match[1] ?? "").replace(/\r\n/g, "\n");
  const doc = YAML.parseDocument(frontmatter);
  if (doc.errors.length) {
    throw new TequioError(`${path}: invalid frontmatter YAML: ${doc.errors[0]?.message}`);
  }
  const result = CardFrontmatterSchema.safeParse(doc.toJS() ?? {});
  if (!result.success) throw new TequioError(formatZodError(`${path}: invalid card frontmatter:`, result.error));
  const fm = result.data;

  const fileMatch = CARD_FILE_RE.exec(basename(path));
  if (fileMatch && padId(fileMatch[1]!) !== fm.id) {
    throw new TequioError(`${path}: frontmatter id ${fm.id} does not match the file name`);
  }
  return { path, fm, frontmatter, body: text.slice(match[0].length) };
}

export function serializeCard(card: Pick<Card, "frontmatter" | "body">): string {
  return `---\n${card.frontmatter}\n---\n${card.body}`;
}

export function readCard(path: string): Card {
  return parseCard(readFileSync(path, "utf8"), path);
}

type ScalarValue = string | number | boolean | null;
type FrontmatterValue = ScalarValue | { [key: string]: FrontmatterValue | undefined };

/** A YAML scalar for one line: plain when that reads back unchanged, else double-quoted. */
export function renderScalar(value: ScalarValue): string {
  if (typeof value !== "string") return String(value);
  const plainSafe = value !== "" && !/[#\n\r"'{}[\],&*!|>%@`]|: |^[\s?:-]|\s$/.test(value);
  if (plainSafe) {
    try {
      if (YAML.parse(value) === value) return value;
    } catch {
      // Not plain-parseable; fall through to quoting.
    }
  }
  return JSON.stringify(value); // a JSON string is a valid YAML double-quoted scalar
}

/** A value for one frontmatter line: a scalar, or a one-line flow map like `{ max_turns: 60, max_usd: 5 }`. */
export function renderValue(value: FrontmatterValue): string {
  if (value === null || typeof value !== "object") return renderScalar(value);
  const entries = Object.entries(value).filter(([, v]) => v !== undefined) as [string, FrontmatterValue][];
  return entries.length ? `{ ${entries.map(([k, v]) => `${k}: ${renderValue(v)}`).join(", ")} }` : "{}";
}

/** Length of a one-line value (scalar or flat flow map) at the start of `s`, or -1 if it isn't one. */
function scalarLength(s: string): number {
  if (s.startsWith("{")) {
    const end = s.indexOf("}");
    return end !== -1 && !s.slice(1, end).includes("{") ? end + 1 : -1;
  }
  if (s.startsWith('"')) {
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "\\") i++;
      else if (s[i] === '"') return i + 1;
    }
    return -1;
  }
  if (s.startsWith("'")) {
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "'" && s[i + 1] === "'") i++;
      else if (s[i] === "'") return i + 1;
    }
    return -1;
  }
  if (s === "" || /^[{[|>&*!]/.test(s)) return -1;
  const comment = s.search(/\s#/);
  return (comment === -1 ? s : s.slice(0, comment)).trimEnd().length;
}

/**
 * Set a top-level scalar in frontmatter text, changing only that value: the
 * key's spacing and its comment (kept at the same column) stay as written.
 * Appends the key if it is missing. Returns null when the existing value isn't
 * a one-line scalar, so the caller can fall back to a full rewrite.
 */
export function setFrontmatterScalar(frontmatter: string, key: string, value: FrontmatterValue): string | null {
  const lines = frontmatter === "" ? [] : frontmatter.split("\n");
  const index = lines.findIndex((l) => l.startsWith(`${key}:`) && (l.length === key.length + 1 || /\s/.test(l[key.length + 1]!)));
  const rendered = renderValue(value);
  if (index === -1) return [...lines, `${key}: ${rendered}`].join("\n");

  const line = lines[index]!;
  const afterKey = line.slice(key.length + 1);
  const gap = afterKey.length - afterKey.trimStart().length;
  const rest = afterKey.trimStart();
  const len = scalarLength(rest);
  const next = lines[index + 1];
  if (len === -1 || (next !== undefined && /^\s+\S/.test(next) && !/^\s+#/.test(next))) return null;

  const head = `${key}:${" ".repeat(Math.max(gap, 1))}${rendered}`;
  const tail = rest.slice(len);
  const comment = tail.trimStart();
  if (!comment) {
    lines[index] = head;
  } else {
    const column = line.length - comment.length;
    lines[index] = `${head}${" ".repeat(Math.max(column - head.length, 1))}${comment}`;
  }
  return lines.join("\n");
}

function applyPatch(frontmatter: string, changes: Record<string, FrontmatterValue>): string {
  let text = frontmatter;
  for (const [key, value] of Object.entries(changes)) {
    const next = setFrontmatterScalar(text, key, value);
    if (next === null) {
      // Unusual layout for this key: rewrite through the YAML document (comments survive, spacing may not).
      const doc = YAML.parseDocument(text);
      doc.set(key, value);
      text = doc.toString().replace(/\n$/, "");
    } else {
      text = next;
    }
  }
  return text;
}

/**
 * Re-read the card from disk, apply dispatcher-owned changes and write it back
 * atomically. Re-reading first keeps edits the person made meanwhile (body,
 * budget). Only the changed values are rewritten; layout and comments stay.
 */
export function updateCard(path: string, patch: CardPatch | ((fm: CardFrontmatter) => CardPatch)): Card {
  const card = readCard(path);
  const requested = typeof patch === "function" ? patch(card.fm) : patch;
  const changes: Record<string, FrontmatterValue> = {};
  for (const key of PATCHABLE) if (key in requested) changes[key] = requested[key] as FrontmatterValue;
  // `id: 0007` reads back as the number 7; store it as a string so it round-trips.
  if (typeof YAML.parse(card.frontmatter)?.id === "number") changes.id = card.fm.id;

  const updated = { ...card, frontmatter: applyPatch(card.frontmatter, changes) };
  const check = parseCard(serializeCard(updated), path);
  for (const [key, value] of Object.entries(changes)) {
    if (JSON.stringify((check.fm as Record<string, unknown>)[key]) !== JSON.stringify(value)) {
      throw new TequioError(`${path}: could not update ${key} safely; the card was left unchanged`);
    }
  }
  atomicWrite(path, serializeCard(updated));
  return check;
}

export function bodyHash(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

/**
 * Replace a card's body, leaving the frontmatter exactly as it is on disk.
 * `baseHash` is the hash of the body the editor started from; if the body
 * changed since (say, in another editor), nothing is written.
 */
export function writeCardBody(path: string, body: string, baseHash: string): { ok: true; card: Card } | { ok: false; card: Card } {
  const card = readCard(path);
  if (bodyHash(card.body) !== baseHash) return { ok: false, card };
  const text = serializeCard({ frontmatter: card.frontmatter, body: body.endsWith("\n") ? body : `${body}\n` });
  const updated = parseCard(text, path);
  atomicWrite(path, text);
  return { ok: true, card: updated };
}

export function effectiveBudget(config: Config, fm: CardFrontmatter): Budget {
  return {
    max_turns: fm.budget?.max_turns ?? config.budget.max_turns,
    max_usd: fm.budget?.max_usd ?? config.budget.max_usd,
  };
}

export function stageConfigFor(config: Config, fm: CardFrontmatter, stage: Stage): StageConfig {
  return { ...config.stages[stage], ...(fm.stages?.[stage] ?? {}) };
}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  return slug || "card";
}

/** A one-line YAML flow mapping, e.g. { max_turns: 60, max_usd: 5 }; null stays null. */
function flowMap(value: Record<string, unknown> | null): string {
  if (value === null) return "null";
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return `{ ${entries.map(([k, v]) => `${k}: ${v !== null && typeof v === "object" ? flowMap(v as Record<string, unknown>) : renderScalar(v as ScalarValue)}`).join(", ")} }`;
}

export function newCardText(opts: {
  id: string;
  title: string;
  type: Card["fm"]["type"];
  status: "backlog" | "ready";
  body?: string;
  repo?: string | null;
  /** Kept from a card draft; new cards leave these to config. */
  gatePlan?: boolean | null;
  budget?: CardFrontmatter["budget"];
  stages?: CardFrontmatter["stages"];
}): string {
  // A comment needs a space before its "#", however long the value is.
  const line = (kv: string, comment?: string) => (comment ? `${kv.padEnd(23)} # ${comment}` : kv);
  // JSON.stringify quotes the title safely as a YAML scalar.
  const fm = [
    line(`id: "${opts.id}"`),
    line(`title: ${JSON.stringify(opts.title)}`),
    line(`type: ${opts.type}`, "research | code | browse | mixed"),
    line(`status: ${opts.status}`, "backlog | ready | in_progress | waiting | review | done | failed"),
    line("stage: null", "research | plan | implement | verify"),
    line(`gate_plan: ${opts.gatePlan ?? null}`, "null uses config gates.plan"),
    line(`repo: ${opts.repo ? renderScalar(opts.repo) : "null"}`, "code cards: path to the repo"),
    line(`budget: ${flowMap(opts.budget ?? null)}`, "e.g. { max_turns: 60, max_usd: 5 }; null uses config"),
    line("cost_usd: 0"),
    line("turns: 0"),
    line("question: null", "set when the card needs you"),
    line("waiting_for: null", "plan_approval | answer | budget | verify"),
    line("error: null"),
    ...(opts.stages && Object.keys(opts.stages).length ? [line(`stages: ${flowMap(opts.stages)}`)] : []),
  ];
  const body = opts.body?.trim() ? opts.body : CARD_BODY_TEMPLATE;
  return `---\n${fm.join("\n")}\n---\n${body.endsWith("\n") ? body : `${body}\n`}`;
}
