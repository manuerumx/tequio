import { EventEmitter } from "node:events";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { watch, type FSWatcher } from "chokidar";
import type { Board } from "../board.js";
import { CARD_FILE_RE, padId } from "../card.js";
import type { Stage } from "../shared/api-types.js";

export interface BoardWatcherEvents {
  /** A card file changed, appeared or went away, or its run lock changed (running flag). */
  card: [id: string];
  /** A file in the card's run folder changed. */
  run: [id: string, file: string];
  /** A stage log grew. */
  log: [id: string, stage: Stage];
  /** config.yaml changed (a hand edit, or Settings); found by the rescan. */
  config: [];
  /** A file in cards/ that isn't a card file appeared, changed or went away. */
  files: [];
}

/**
 * Watches cards/ and runs/ and reports changes per card, debounced per file,
 * so an edit in an editor reaches the board within a second.
 */
export class BoardWatcher extends EventEmitter<BoardWatcherEvents> {
  private watcher?: FSWatcher;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private rescanTimer?: NodeJS.Timeout;
  private signatures = new Map<string, string>();
  private configSignature = "";
  private skippedSignature = "";

  constructor(
    private readonly board: Board,
    private readonly debounceMs = 100,
    private readonly opts: { rescanMs?: number; fileEvents?: boolean } = {},
  ) {
    super();
  }

  async start(): Promise<void> {
    this.signatures = this.cardSignatures();
    this.configSignature = this.configStamp();
    this.skippedSignature = this.skippedStamp();
    // File events can be missed (macOS merges or drops them, especially right
    // after a watch starts); a cheap rescan of card files heals that.
    this.rescanTimer = setInterval(() => this.rescan(), this.opts.rescanMs ?? 5000);
    if (this.opts.fileEvents === false) return;
    this.watcher = watch([this.board.cardsDir, this.board.runsDir], {
      ignoreInitial: true,
      depth: 3,
      // Temp files from atomic writes and the agents' own config dir are noise.
      ignored: (path) => path.includes(".tmp-") || path.includes(`${sep}.claude`),
    });
    this.watcher.on("all", (_event, path) => this.debounce(path));
    await new Promise<void>((resolve) => this.watcher!.once("ready", () => resolve()));
  }

  async close(): Promise<void> {
    clearInterval(this.rescanTimer);
    for (const t of this.timers.values()) clearTimeout(t);
    await this.watcher?.close();
  }

  /** mtime, size and running state of every card file, by id. */
  private cardSignatures(): Map<string, string> {
    const out = new Map<string, string>();
    for (const { id, path } of this.board.cardFiles()) {
      try {
        const st = statSync(path);
        const lock = join(this.board.runDir(id), ".lock");
        out.set(id, `${st.mtimeMs}:${st.size}:${existsSync(lock) ? "L" : ""}`);
      } catch {
        // Removed between listing and stat; the next rescan settles it.
      }
    }
    return out;
  }

  private configStamp(): string {
    try {
      const st = statSync(this.board.configPath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "";
    }
  }

  /** Names of the files in cards/ the board skips. */
  private skippedStamp(): string {
    return this.board.skippedCardNames().join("\n");
  }

  /**
   * Emit `card` for cards whose file or lock changed since the last look,
   * `config` when config.yaml did, and `files` when the skipped files did.
   */
  rescan(): void {
    const config = this.configStamp();
    if (config !== this.configSignature) {
      this.configSignature = config;
      this.emit("config");
    }
    const skipped = this.skippedStamp();
    if (skipped !== this.skippedSignature) {
      this.skippedSignature = skipped;
      this.emit("files");
    }
    const next = this.cardSignatures();
    for (const [id, sig] of next) if (this.signatures.get(id) !== sig) this.emit("card", id);
    for (const id of this.signatures.keys()) if (!next.has(id)) this.emit("card", id);
    this.signatures = next;
  }

  private debounce(path: string): void {
    clearTimeout(this.timers.get(path));
    this.timers.set(
      path,
      setTimeout(() => {
        this.timers.delete(path);
        this.classify(path);
      }, this.debounceMs),
    );
  }

  /** Map a changed path to card events. */
  classify(path: string): void {
    const inCards = relative(this.board.cardsDir, path);
    if (!inCards.startsWith("..") && !inCards.includes(sep)) {
      const name = basename(path);
      const m = CARD_FILE_RE.exec(name);
      if (m) this.emit("card", padId(m[1]!));
      else if (!name.startsWith(".")) {
        this.skippedSignature = this.skippedStamp();
        this.emit("files");
      }
      return;
    }
    const parts = relative(this.board.runsDir, path).split(sep);
    const id = parts[0];
    if (!id || id.startsWith("..") || !/^\d+$/.test(id)) return; // also skips archived "0007.reset-…" folders
    if (parts.length === 2 && parts[1] === ".lock") this.emit("card", id);
    else if (parts.length === 2 && parts[1]) this.emit("run", id, parts[1]);
    else if (parts.length === 3 && parts[1] === "logs") {
      const m = /^(research|plan|implement|verify)\.jsonl$/.exec(parts[2]!);
      if (m) this.emit("log", id, m[1] as Stage);
    }
  }
}

/**
 * Reads complete JSON lines from a growing file. A line still being written
 * (no trailing newline yet) is left for the next read.
 */
export class JsonlTail {
  private offset = 0;

  constructor(private readonly path: string) {}

  /** Records appended since the last read; the first read returns at most the last `initialLimit`. */
  read(initialLimit = 200): unknown[] {
    if (!existsSync(this.path)) return [];
    const size = statSync(this.path).size;
    if (size < this.offset) this.offset = 0; // truncated or replaced
    if (size === this.offset) return [];
    const first = this.offset === 0;
    const fd = openSync(this.path, "r");
    let text: string;
    try {
      const buf = Buffer.alloc(size - this.offset);
      readSync(fd, buf, 0, buf.length, this.offset);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
    const end = text.lastIndexOf("\n");
    if (end === -1) return [];
    this.offset += Buffer.byteLength(text.slice(0, end + 1));
    let lines = text.slice(0, end).split("\n").filter(Boolean);
    if (first) lines = lines.slice(-initialLimit);
    const records: unknown[] = [];
    for (const line of lines) {
      try {
        records.push(JSON.parse(line));
      } catch {
        // A corrupt line is skipped rather than ending the tail.
      }
    }
    return records;
  }
}
