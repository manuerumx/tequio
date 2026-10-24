import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CARD_FILE_RE, newCardText, padId, slugify, type Card } from "./card.js";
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
