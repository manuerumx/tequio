import { describe, expect, it } from "vitest";
import { CONFIG_TEMPLATE, DEFAULT_CONFIG, parseConfig, setVaultInConfig } from "../src/config.js";

describe("parseConfig", () => {
  it("the init template equals the defaults", () => {
    expect(parseConfig(CONFIG_TEMPLATE)).toEqual(DEFAULT_CONFIG);
  });

  it("fills an empty file with defaults", () => {
    expect(parseConfig("")).toEqual(DEFAULT_CONFIG);
  });

  it("merges partial overrides into the defaults", () => {
    const config = parseConfig("budget: { max_usd: 2 }\nstages:\n  research: { model: claude-haiku-5-5 }\n");
    expect(config.budget).toEqual({ max_turns: 60, max_usd: 2 });
    expect(config.stages.research).toEqual({ executor: "claude", model: "claude-haiku-5-5" });
    expect(config.stages.plan).toEqual(DEFAULT_CONFIG.stages.plan);
  });

  it("names the bad field", () => {
    expect(() => parseConfig("budget: { max_usd: -1 }")).toThrow(/budget\.max_usd/);
    expect(() => parseConfig("stages: { plan: { executor: gpt } }")).toThrow(/stages\.plan\.executor/);
  });

  it("reports invalid YAML", () => {
    expect(() => parseConfig("budget: [")).toThrow(/invalid YAML/);
  });
});

describe("setVaultInConfig", () => {
  it("changes only the vault line of the template", () => {
    const updated = setVaultInConfig(CONFIG_TEMPLATE, "/Users/me/Notes");
    expect(updated).toContain("  vault: /Users/me/Notes    # Obsidian vault path for finished research cards");
    expect(updated.split("\n").filter((l, i) => l !== CONFIG_TEMPLATE.split("\n")[i])).toHaveLength(1);
    expect(parseConfig(updated).notes.vault).toBe("/Users/me/Notes");
  });

  it("quotes paths YAML would misread and adds the key when missing", () => {
    expect(parseConfig(setVaultInConfig(CONFIG_TEMPLATE, "/Users/me/My Vault #1")).notes.vault).toBe("/Users/me/My Vault #1");
    expect(parseConfig(setVaultInConfig("budget: { max_usd: 2 }\n", "/v")).notes.vault).toBe("/v");
  });
});
