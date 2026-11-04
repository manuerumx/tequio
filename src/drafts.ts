import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionContext } from "./actions.js";
import type { Board } from "./board.js";
import { CARD_FILE_RE, newCardText, padId, parseCard, readCard, slugify, type Card, type CardFrontmatter } from "./card.js";
import { allowedRepos, boardBaseDir, findAllowedRepo, usesRepo } from "./code.js";
import type { Config } from "./config.js";
import { opencodeCapabilityProblem } from "./executors/opencode.js";
import { acquireLock } from "./fsutil.js";
import { appendProgress } from "./progress.js";
import { STAGE_DEFINITIONS } from "./stages/definitions.js";
import { loadState, saveState, type RunState } from "./state.js";
import { CARD_TYPES, TequioError, type CardType, type Stage } from "./types.js";

/**
 * Card drafts: a research card asked to create Tequio cards writes them to
 * work/cards/ in its run folder (the only place its agents may write). At
 * Review or Done the person adds the valid ones to the Backlog.
 */
export const DRAFTS_DIR = join("work", "cards");

const MAX_DRAFT_BYTES = 256 * 1024;
const EXECUTOR_STAGES = ["research", "implement"] as const satisfies readonly Stage[];

export interface DraftCheck {
  /** File name in work/cards/. */
  file: string;
  ok: boolean;
  /** Why it can't be added (ok false). */
  reason?: string;
  /** The parsed draft (ok true). */
  fm?: CardFrontmatter;
  body?: string;
}

export function draftsDir(runDir: string): string {
  return join(runDir, DRAFTS_DIR);
}

function draftFiles(runDir: string): string[] {
  const dir = draftsDir(runDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith(".") && !e.name.includes(".tmp-"))
    .map((e) => e.name)
    .sort();
}

/** Which card types OpenCode may run Research or Implement for. */
function opencodeTypes(): CardType[] {
  return CARD_TYPES.filter((t) => EXECUTOR_STAGES.every((s) => opencodeCapabilityProblem(s, STAGE_DEFINITIONS[s].capabilities(t)) === null));
}

/** Why a draft's executors can't be used on this board, or null. */
function stagesProblem(config: Config, fm: CardFrontmatter): string | null {
  for (const [stage, s] of Object.entries(fm.stages ?? {}) as [Stage, { executor?: string; model?: string }][]) {
    if (!s) continue;
    const executor = s.executor ?? config.stages[stage].executor;
    if (executor === "claude") continue;
    if (executor !== "opencode") return `stages.${stage}: executor ${executor} isn't allowed; use claude or opencode.`;
    if (!(EXECUTOR_STAGES as readonly Stage[]).includes(stage)) return `stages.${stage}: only Research and Implement can run on OpenCode.`;
    const model = s.model ?? config.stages[stage].model;
    if (!config.opencode.models.includes(model)) {
      return `stages.${stage}: ${model} is not on opencode.models (allowed: ${config.opencode.models.join(", ") || "none"}).`;
    }
    const capability = opencodeCapabilityProblem(stage, STAGE_DEFINITIONS[stage].capabilities(fm.type));
    if (capability) return `stages.${stage}: a ${fm.type} card can't run it on OpenCode. ${capability}`;
  }
  return null;
}

/** Check every file in a run's work/cards/. Reads only. */
export function checkDrafts(board: Board, config: Config, runDir: string): DraftCheck[] {
  const dir = draftsDir(runDir);
  const seen = new Map<string, string>();
  return draftFiles(runDir).map((file): DraftCheck => {
    const bad = (reason: string): DraftCheck => ({ file, ok: false, reason });
    if (!CARD_FILE_RE.test(file)) return bad("Card files are named NNNN-title.card.md.");
    const path = join(dir, file);
    if (statSync(path).size > MAX_DRAFT_BYTES) return bad(`Larger than ${MAX_DRAFT_BYTES / 1024} KB.`);
    let card: Card;
    try {
      card = parseCard(readFileSync(path, "utf8"), path);
    } catch (err) {
      const message = (err as Error).message;
      return bad(message.startsWith(`${path}: `) ? message.slice(path.length + 2) : message);
    }
    const { fm } = card;
    if (usesRepo(fm.type)) {
      if (!fm.repo) return bad(`A ${fm.type} card needs a repo from repos.allow.`);
      if (!findAllowedRepo(config, boardBaseDir(board), fm.repo)) return bad(`repo ${fm.repo} isn't on repos.allow.`);
    } else if (fm.repo) {
      return bad("Only code and mixed cards have a repo.");
    }
    const stages = stagesProblem(config, fm);
    if (stages) return bad(stages);
    const twin = seen.get(fm.id);
    if (twin) return bad(`Card id ${fm.id} is also used by ${twin}.`);
    seen.set(fm.id, file);
    return { file, ok: true, fm, body: card.body };
  });
}

/** One draft as it would be added. */
export interface DraftToAdd {
  file: string;
  /** The id on the board. */
  id: string;
  /** The draft's own id, when Tequio renumbered it. */
  from: string | null;
  title: string;
  type: CardType;
  repo: string | null;
  /** "claude" or "opencode/<model>", from the draft's stages (or config). */
  research: string;
  implement: string;
  /** The card file's full text. */
  text: string;
}

export interface DraftsPlan {
  cardId: string;
  add: DraftToAdd[];
  invalid: { file: string; reason: string }[];
  /** Drafts added earlier, with the id each got. */
  added: { file: string; id: string }[];
  /** Some draft ids were taken on the board, so every draft got the next free ids in order. */
  renumbered: boolean;
}

function executorLabel(config: Config, fm: CardFrontmatter, stage: Stage): string {
  const s = { ...config.stages[stage], ...(fm.stages?.[stage] ?? {}) };
  return s.executor === "opencode" ? s.model : s.executor;
}

/** Card ids in text (not issue numbers like #1234, nor parts of longer tokens) mapped through `ids`. */
function renumberRefs(text: string, ids: Map<string, string>): string {
  return text.replace(/(?<![#\w.])(\d{4})(?![\w])/g, (m, id: string) => ids.get(id) ?? m);
}

function availability(fm: CardFrontmatter): string | null {
  if (fm.status !== "review" && fm.status !== "done") return `Card ${fm.id} is ${fm.status}; its card drafts can be added at Review or once it is done.`;
  return null;
}

/** What adding the drafts would do. Reads only; throws when there is nothing to add. */
export function planDrafts(ctx: ActionContext, id: string): DraftsPlan {
  const card = readCard(ctx.board.findCardPath(id));
  const runDir = ctx.board.runDir(card.fm.id);
  const state = existsSync(runDir) ? loadState(runDir) : null;
  return buildPlan(ctx, card, runDir, state, true);
}

function buildPlan(ctx: ActionContext, card: Card, runDir: string, state: RunState | null, strict: boolean): DraftsPlan {
  const { board, config } = ctx;
  const unavailable = availability(card.fm);
  if (unavailable && strict) throw new TequioError(unavailable);
  const added = state?.drafts?.added ?? [];
  const checks = checkDrafts(board, config, runDir).filter((d) => !added.some((a) => a.file === d.file));
  const valid = checks.filter((d) => d.ok).sort((a, b) => a.fm!.id.localeCompare(b.fm!.id));
  const invalid = checks.filter((d) => !d.ok).map((d) => ({ file: d.file, reason: d.reason! }));
  if (strict && !valid.length) {
    const why = invalid.length ? ` ${invalid.length} ${invalid.length === 1 ? "draft has" : "drafts have"} problems: ${invalid.map((d) => `${d.file}: ${d.reason}`).join("; ")}` : "";
    throw new TequioError(
      added.length && !invalid.length
        ? `Card ${card.fm.id}'s drafts are already on the board (${added.map((a) => a.id).join(", ")}).`
        : `Card ${card.fm.id} has no card drafts to add in ${DRAFTS_DIR}/.${why}`,
    );
  }
  const taken = new Set(board.cardFiles().map((c) => c.id));
  const renumbered = valid.some((d) => taken.has(d.fm!.id));
  const ids = new Map<string, string>();
  let next = Number.parseInt(board.nextId(), 10);
  for (const d of valid) ids.set(d.fm!.id, renumbered ? padId(next++) : d.fm!.id);
  const add = valid.map((d): DraftToAdd => {
    const fm = d.fm!;
    const newId = ids.get(fm.id)!;
    const body = renumbered ? renumberRefs(d.body!, ids) : d.body!;
    return {
      file: d.file,
      id: newId,
      from: newId === fm.id ? null : fm.id,
      title: fm.title,
      type: fm.type,
      repo: fm.repo,
      research: executorLabel(config, fm, "research"),
      implement: executorLabel(config, fm, "implement"),
      text: newCardText({ id: newId, title: fm.title, type: fm.type, status: "backlog", body, repo: fm.repo, gatePlan: fm.gate_plan, budget: fm.budget, stages: fm.stages }),
    };
  });
  return { cardId: card.fm.id, add, invalid, added, renumbered };
}

/** For the board: how many drafts the card has, and whether they can be added now. Never throws. */
export function draftsSummary(ctx: ActionContext, card: Card, state: RunState | null): { pending: number; invalid: number; added: string[]; canAdd: boolean } | null {
  const runDir = ctx.board.runDir(card.fm.id);
  if (!existsSync(draftsDir(runDir)) && !state?.drafts) return null;
  try {
    const plan = buildPlan(ctx, card, runDir, state, false);
    if (!plan.add.length && !plan.invalid.length && !plan.added.length) return null;
    return { pending: plan.add.length, invalid: plan.invalid.length, added: plan.added.map((a) => a.id), canAdd: !availability(card.fm) && plan.add.length > 0 };
  } catch {
    return null;
  }
}

/**
 * Add the card's valid drafts to the Backlog, under the card's lock. Drafts
 * stay in work/cards/ as part of the run's record; state.json remembers which
 * were added, so none is added twice.
 */
export function addDrafts(ctx: ActionContext, id: string): string {
  const path = ctx.board.findCardPath(id);
  const cardId = readCard(path).fm.id;
  const runDir = ctx.board.runDir(cardId);
  if (!existsSync(runDir)) throw new TequioError(`Card ${cardId} hasn't run, so it has no card drafts.`);
  const release = acquireLock(join(runDir, ".lock"), `Card ${cardId}`);
  try {
    const card = readCard(path);
    const state = loadState(runDir);
    if (!state) throw new TequioError(`Card ${cardId} hasn't run, so it has no card drafts.`);
    const plan = buildPlan(ctx, card, runDir, state, true);
    const done: { file: string; id: string }[] = [];
    let failure = "";
    for (const d of plan.add) {
      const target = join(ctx.board.cardsDir, `${d.id}-${slugify(d.title)}.card.md`);
      try {
        parseCard(d.text, target); // the checked draft must still be a card once rewritten
        writeFileSync(target, d.text, { flag: "wx" });
        done.push({ file: d.file, id: d.id });
      } catch (err) {
        failure = ` Stopped at ${d.file}: ${(err as Error).message}`;
        break;
      }
    }
    if (done.length) {
      state.drafts = { added: [...plan.added, ...done] };
      saveState(runDir, state);
      const list = done.map((d) => d.id).join(", ");
      appendProgress(runDir, { time: (ctx.now ?? (() => new Date()))(), stage: "run", outcome: "drafts added", summary: `Added ${done.length} card ${done.length === 1 ? "draft" : "drafts"} to Backlog: ${list}.${failure}` });
    }
    if (!done.length) throw new TequioError(`No card drafts were added.${failure}`);
    const skipped = plan.invalid.length ? ` ${plan.invalid.length} ${plan.invalid.length === 1 ? "draft was" : "drafts were"} left out.` : "";
    return `Added ${done.length} ${done.length === 1 ? "card" : "cards"} to Backlog: ${done.map((d) => d.id).join(", ")}.${plan.renumbered ? " Their ids were renumbered." : ""}${skipped}${failure}`;
  } finally {
    release();
  }
}

/** The "Creating Tequio cards" section of a research card's prompt for Research, Plan and Implement. */
export function cardFormatSection(board: Board, config: Config): string {
  const next = board.nextId();
  const repos = allowedRepos(config, boardBaseDir(board)).map((r) => r.label);
  const models = config.opencode.models;
  const ocTypes = opencodeTypes();
  const example = [
    "---",
    `id: "${next}"`,
    'title: "Short title of the task"',
    `type: ${repos.length ? "code" : "research"}`,
    "status: backlog",
    ...(repos.length ? [`repo: ${repos[0]}`] : []),
    ...(models.length ? [`stages: { research: { executor: opencode, model: ${models[0]} }, implement: { executor: opencode, model: ${models[0]} } }`] : []),
    "---",
    "## Goal",
    "What the card should achieve, with links to its sources.",
    "",
    "## Acceptance criteria",
    "- [ ] A criterion a reviewer can check.",
    "",
    "## Context",
    "- Links, paths and anything else the agents need.",
  ].join("\n");
  return [
    "## Creating Tequio cards",
    "",
    "This applies only if the card asks you to create Tequio cards (tasks for the board). The board is outside your working directory, so you can't see or change its cards. The Implement stage writes each new card as its own file in work/cards/; Research and Plan only plan them. Tequio checks the drafts and, at Review, the person adds the valid ones to the Backlog with one click. Don't write anywhere else, and don't ask the person to move the files.",
    "",
    `- File name: work/cards/NNNN-short-title.card.md. Number the cards from ${next} up (the board's next free id), one id each, in the order they should run. If those ids are taken by the time they are added, Tequio renumbers them and updates references to them.`,
    "- Refer to other new cards by their 4-digit id, for example \"Depends on 0012\".",
    "- Each file is YAML frontmatter followed by the card body, exactly like this:",
    "",
    "```",
    example,
    "```",
    "",
    `- type: research (answer a question with a report), code (change a repo), browse (do a task in a browser), mixed (code plus browser).`,
    repos.length
      ? `- repo: code and mixed cards only, one of: ${repos.join(", ")}. Leave it out for research and browse cards.`
      : "- repo: no repos are allowed on this board, so don't create code or mixed cards.",
    models.length && ocTypes.length
      ? `- stages: optional. Leave it out to use the board's defaults. Research and Implement of ${ocTypes.join(" and ")} cards may instead run on OpenCode with one of these models: ${models.join(", ")}. Plan and Verify always run on Claude.`
      : "- Leave out stages: the board's defaults apply.",
    "- Leave out the other fields (stage, cost, turns and so on); Tequio sets them. status is always backlog.",
  ].join("\n");
}

/** For Verify of a research card: the format rule and Tequio's own check of the drafts. */
export function draftsCheckSection(board: Board, config: Config, runDir: string): string {
  const checks = checkDrafts(board, config, runDir);
  const lines = checks.map((d) =>
    d.ok
      ? `- ${d.file}: valid (${d.fm!.type}${d.fm!.repo ? `, repo ${d.fm!.repo}` : ""}; Research ${executorLabel(config, d.fm!, "research")}, Implement ${executorLabel(config, d.fm!, "implement")})`
      : `- ${d.file}: invalid. ${d.reason}`,
  );
  return [
    "## Card drafts (checked by Tequio)",
    "",
    "If the card asks for Tequio cards to be created or added to the backlog, the agents write them as drafts in work/cards/, and the person adds the valid ones to the Backlog at Review with one click. A criterion asking for that passes when the drafts it needs are valid below; it isn't left for the person. Invalid drafts are not added: count them as failures and say what to fix.",
    "",
    lines.length ? lines.join("\n") : "(work/cards/ has no drafts.)",
  ].join("\n");
}
