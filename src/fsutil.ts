import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { TequioError } from "./types.js";

/** Write via a temp file and rename, so readers never see a half-written file. */
export function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether a lock file is held by a live process (this one included). */
export function lockHeld(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  const pid = Number.parseInt(readFileSync(lockPath, "utf8"), 10);
  return Number.isInteger(pid) && processAlive(pid);
}

/**
 * Take an exclusive lock file holding this process's pid (and an optional
 * label on the next line). A lock left by a process that no longer exists is
 * treated as stale and replaced.
 */
export function acquireLock(lockPath: string, what: string, label?: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, label ? `${process.pid}\n${label}` : String(process.pid));
      closeSync(fd);
      return () => rmSync(lockPath, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = Number.parseInt(readFileSync(lockPath, "utf8"), 10);
      if (Number.isInteger(pid) && pid !== process.pid && processAlive(pid)) {
        throw new TequioError(`${what} is already running (pid ${pid}).`);
      }
      if (pid === process.pid) throw new TequioError(`${what} is already running in this process.`);
      rmSync(lockPath, { force: true });
    }
  }
  throw new TequioError(`Could not lock ${what}.`);
}
