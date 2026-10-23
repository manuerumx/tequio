import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CardFrontmatter } from "./card.js";
import { renderScalar } from "./card.js";

export type PublishResult = { published: string[] } | { skipped: string };

/** Characters Obsidian (or the filesystem) won't take in a note name. */
export function noteName(text: string): string {
  return text
    .replace(/[*"\\/<>:|?#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .trim();
}

export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

function note(fm: CardFrontmatter, date: string, kind: "research" | "result", body: string): string {
  return `---
card: ${renderScalar(fm.id)}
title: ${renderScalar(fm.title)}
type: ${fm.type}
date: ${date}
tags: [tequio, ${fm.type}, ${kind}]
---
${body.trim()}
`;
}

/**
 * Copy a finished research card's research.md and result.md into
 * <vault>/Tequio/ as Obsidian notes, the result note linking to the research
 * note. Re-publishing a card overwrites its own two notes.
 */
export function publishResearch(opts: {
  vault: string | null;
  fm: CardFrontmatter;
  runDir: string;
  date: Date;
}): PublishResult {
  if (!opts.vault) return { skipped: "no notes.vault set in config.yaml (set one with `tequio init --vault <path>`)" };
  const vault = expandHome(opts.vault);
  if (!existsSync(vault) || !statSync(vault).isDirectory()) return { skipped: `the vault folder ${vault} does not exist` };

  const files = { research: join(opts.runDir, "research.md"), result: join(opts.runDir, "result.md") };
  for (const file of Object.values(files)) {
    if (!existsSync(file)) return { skipped: `${file} is missing` };
  }

  const dir = join(vault, "Tequio");
  mkdirSync(dir, { recursive: true });
  const date = opts.date.toISOString().slice(0, 10);
  const base = noteName(`${opts.fm.id} ${opts.fm.title}`);
  const researchName = `${base} (research)`;
  const researchPath = join(dir, `${researchName}.md`);
  const resultPath = join(dir, `${base}.md`);

  writeFileSync(researchPath, note(opts.fm, date, "research", readFileSync(files.research, "utf8")));
  const result = readFileSync(files.result, "utf8");
  writeFileSync(resultPath, note(opts.fm, date, "result", `Research notes: [[${researchName}]]\n\n${result}`));
  return { published: [resultPath, researchPath] };
}
