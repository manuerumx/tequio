import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Append-only JSON Lines file. Each write is synchronous so a crash loses at most one line. */
export class JsonlLog {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  write(record: Record<string, unknown>): void {
    appendFileSync(this.path, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`);
  }
}
