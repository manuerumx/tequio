import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Stage } from "./types.js";

export interface ProgressEntry {
  time: Date;
  stage: Stage | "run";
  attempt?: number;
  outcome: string;
  turns?: number;
  costUsd?: number;
  summary: string;
}

export function progressPath(runDir: string): string {
  return join(runDir, "PROGRESS.md");
}

export function ensureProgress(runDir: string, cardId: string, title: string): void {
  const path = progressPath(runDir);
  if (!existsSync(path)) writeFileSync(path, `# Progress · ${cardId} ${title}\n`);
}

export function readProgress(runDir: string): string {
  const path = progressPath(runDir);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function formatProgressEntry(e: ProgressEntry): string {
  const parts: string[] = [e.time.toISOString().replace(/\.\d{3}Z$/, "Z"), e.stage];
  if (e.attempt && e.attempt > 1) parts[1] = `${e.stage} (attempt ${e.attempt})`;
  parts.push(e.outcome);
  if (e.turns !== undefined) parts.push(`${e.turns} ${e.turns === 1 ? "turn" : "turns"}`);
  if (e.costUsd !== undefined) parts.push(`$${e.costUsd.toFixed(2)}`);
  return `\n## ${parts.join(" · ")}\n\n${e.summary.trim()}\n`;
}

export function appendProgress(runDir: string, entry: ProgressEntry): void {
  appendFileSync(progressPath(runDir), formatProgressEntry(entry));
}
