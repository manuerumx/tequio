import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCard } from "../src/card.js";
import { expandHome, noteName, publishResearch } from "../src/publish.js";
import { PRD_CARD, tempDir } from "./helpers.js";

const fm = parseCard(PRD_CARD, "/x/0007-compare-vector-dbs.card.md").fm;
const date = new Date("2026-10-23T15:00:00Z");

function runDir() {
  const dir = tempDir();
  writeFileSync(join(dir, "research.md"), "# Research\n\nFindings.\n");
  writeFileSync(join(dir, "result.md"), "# Recommendation\n\nUse Qdrant.\n");
  return dir;
}

describe("publishResearch", () => {
  it("writes a result note linking to a research note, with frontmatter", () => {
    const vault = tempDir();
    const res = publishResearch({ vault, fm, runDir: runDir(), date });
    const dir = join(vault, "Tequio");
    const result = join(dir, "0007 Compare vector databases for Distill.md");
    const research = join(dir, "0007 Compare vector databases for Distill (research).md");
    expect(res).toEqual({ published: [result, research] });

    expect(readFileSync(result, "utf8")).toBe(`---
card: "0007"
title: Compare vector databases for Distill
type: research
date: 2026-10-23
tags: [tequio, research, result]
---
Research notes: [[0007 Compare vector databases for Distill (research)]]

# Recommendation

Use Qdrant.
`);
    expect(readFileSync(research, "utf8")).toContain("tags: [tequio, research, research]\n---\n# Research\n\nFindings.\n");
  });

  it("overwrites the card's own notes when published again", () => {
    const vault = tempDir();
    const dir = runDir();
    publishResearch({ vault, fm, runDir: dir, date });
    writeFileSync(join(dir, "result.md"), "Updated.\n");
    publishResearch({ vault, fm, runDir: dir, date });
    expect(readFileSync(join(vault, "Tequio", "0007 Compare vector databases for Distill.md"), "utf8")).toContain("Updated.");
  });

  it("skips with a reason when there is nowhere to publish", () => {
    expect(publishResearch({ vault: null, fm, runDir: runDir(), date })).toMatchObject({ skipped: expect.stringMatching(/no notes\.vault/) });
    expect(publishResearch({ vault: "/no/such/vault", fm, runDir: runDir(), date })).toMatchObject({ skipped: expect.stringMatching(/does not exist/) });
    const empty = tempDir();
    mkdirSync(join(empty, "x"));
    expect(publishResearch({ vault: tempDir(), fm, runDir: empty, date })).toMatchObject({ skipped: expect.stringMatching(/research\.md is missing/) });
  });
});

describe("helpers", () => {
  it("cleans note names", () => {
    expect(noteName('0008 What is "RAG"? A/B: tests #1 [draft]')).toBe("0008 What is RAG A B tests 1 draft");
  });

  it("expands ~", () => {
    expect(expandHome("~/Notes")).toBe(join(homedir(), "Notes"));
    expect(expandHome("/abs")).toBe("/abs");
  });
});
