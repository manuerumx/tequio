import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CARD_FILE_RE, newCardText, padId, parseCard, slugify, type Card } from "./card.js";
import { CONFIG_TEMPLATE, loadConfig, type Config } from "./config.js";
import { TequioError } from "./types.js";

export class Board {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  get configPath(): string {
    return join(this.root, "config.yaml");
  }
  get cardsDir(): string {
    return join(this.root, "cards");
  }
  get runsDir(): string {
    return join(this.root, "runs");
  }
  /** CLAUDE_CONFIG_DIR for agent sessions: isolates them from ~/.claude and its login. */
  get agentConfigDir(): string {
    return join(this.root, ".claude");
  }

  /** Tequio's own browser profile: sites you sign in to for browser cards. Never your daily profile. */
  get browserProfileDir(): string {
    return join(this.root, "browser-profile");
  }

  /** Code cards' git worktrees, one folder per card. */
  get worktreesDir(): string {
    return join(this.root, "worktrees");
  }

  runDir(id: string): string {
    return join(this.runsDir, padId(id));
  }

  worktreeDir(id: string): string {
    return join(this.worktreesDir, padId(id));
  }

  loadConfig(): Config {
    return loadConfig(this.configPath);
  }

  /** Create the board layout. Existing files are left alone. Returns what was created. */
  init(): string[] {
    const created: string[] = [];
    for (const dir of [this.root, this.cardsDir, this.runsDir, this.agentConfigDir]) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
        created.push(dir);
      }
    }
    const files: [string, string][] = [
      [this.configPath, CONFIG_TEMPLATE],
      // Agent session transcripts, code cards' checkouts, the browser profile (with its logins) and OpenCode's data stay out of git.
      [join(this.root, ".gitignore"), ".claude/\nworktrees/\nbrowser-profile/\nbrowser.lock\nopencode/\n"],
    ];
    for (const [path, content] of files) {
      if (!existsSync(path)) {
        writeFileSync(path, content);
        created.push(path);
      }
    }
    return created;
  }

  cardFiles(): { id: string; path: string }[] {
    if (!existsSync(this.cardsDir)) return [];
    return readdirSync(this.cardsDir)
      .map((name) => ({ name, m: CARD_FILE_RE.exec(name) }))
      .filter((x) => x.m)
      .map((x) => ({ id: padId(x.m![1]!), path: join(this.cardsDir, x.name) }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Names of files in cards/ the board doesn't read because their name isn't
   * NNNN-title.card.md. Dotfiles and atomic-write temp files aren't listed.
   */
  skippedCardNames(): string[] {
    if (!existsSync(this.cardsDir)) return [];
    return readdirSync(this.cardsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith(".") && !e.name.includes(".tmp-") && !CARD_FILE_RE.test(e.name))
      .map((e) => e.name)
      .sort();
  }

  /** The skipped files with what to do about each. */
  skippedCardFiles(): { name: string; reason: string }[] {
    return this.skippedCardNames().map((name) => ({ name, reason: skippedReason(join(this.cardsDir, name)) }));
  }

  findCardPath(id: string): string {
    const want = padId(id);
    const matches = this.cardFiles().filter((c) => c.id === want);
    if (matches.length === 0) throw new TequioError(`No card ${want} in ${this.cardsDir}`);
    if (matches.length > 1) {
      throw new TequioError(`More than one file for card ${want}: ${matches.map((m) => m.path).join(", ")}`);
    }
    return matches[0]!.path;
  }

  nextId(): string {
    const ids = this.cardFiles().map((c) => Number.parseInt(c.id, 10));
    return padId((ids.length ? Math.max(...ids) : 0) + 1);
  }

  createCard(
    title: string,
    type: Card["fm"]["type"],
    status: "backlog" | "ready",
    body?: string,
    repo?: string | null,
  ): { id: string; path: string } {
    if (!existsSync(this.cardsDir)) throw new TequioError(`No board at ${this.root}. Run \`tequio init\` first.`);
    const id = this.nextId();
    const path = join(this.cardsDir, `${id}-${slugify(title)}.card.md`);
    writeFileSync(path, newCardText({ id, title, type, status, body, repo }), { flag: "wx" });
    return { id, path };
  }
}

/** Why a misnamed file isn't on the board, and whether renaming it is enough. */
function skippedReason(path: string): string {
  const base = "Card files are named NNNN-title.card.md, so the board doesn't read it.";
  const name = basename(path);
  if (!/^\d+-.+\.md$/.test(name)) return base;
  const renamed = join(dirname(path), name.replace(/\.md$/, ".card.md"));
  try {
    parseCard(readFileSync(path, "utf8"), renamed);
    return `${base} Rename it to ${basename(renamed)}.`;
  } catch (err) {
    const message = (err as Error).message;
    const detail = message.startsWith(`${renamed}: `) ? message.slice(renamed.length + 2) : message;
    return `${base} Renaming it to ${basename(renamed)} isn't enough: ${detail}`;
  }
}
