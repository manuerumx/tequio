import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAgentEnv, loadApiKey } from "../src/auth.js";
import { tempDir } from "./helpers.js";

describe("loadApiKey", () => {
  it("reads TEQUIO_ANTHROPIC_API_KEY from a .env file", () => {
    const env = join(tempDir(), ".env");
    writeFileSync(env, "OTHER=1\nTEQUIO_ANTHROPIC_API_KEY=sk-from-file\n");
    expect(loadApiKey({ parentEnv: {}, envFiles: [env] })).toBe("sk-from-file");
  });

  it("prefers the process environment", () => {
    expect(loadApiKey({ parentEnv: { TEQUIO_ANTHROPIC_API_KEY: "sk-env" }, envFiles: [] })).toBe("sk-env");
  });

  it("ignores a stray ANTHROPIC_API_KEY", () => {
    const env = join(tempDir(), ".env");
    writeFileSync(env, "ANTHROPIC_API_KEY=sk-wrong\n");
    expect(() => loadApiKey({ parentEnv: { ANTHROPIC_API_KEY: "sk-wrong" }, envFiles: [env] })).toThrow(/No API key/);
  });

  it("does not load the .env into process.env", () => {
    const env = join(tempDir(), ".env");
    writeFileSync(env, "TEQUIO_ANTHROPIC_API_KEY=sk-from-file\n");
    loadApiKey({ parentEnv: {}, envFiles: [env] });
    expect(process.env.TEQUIO_ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe("buildAgentEnv", () => {
  it("passes only safe variables plus the key and isolated config dir", () => {
    const env = buildAgentEnv({
      apiKey: "sk-tequio",
      agentConfigDir: "/b/.claude",
      parentEnv: {
        PATH: "/usr/bin",
        HOME: "/Users/x",
        LANG: "en_US.UTF-8",
        ANTHROPIC_API_KEY: "sk-stray",
        ANTHROPIC_AUTH_TOKEN: "bearer",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CONFIG_DIR: "/Users/x/.claude",
        ANTHROPIC_BASE_URL: "https://proxy",
        AWS_SECRET_ACCESS_KEY: "aws",
      },
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/Users/x",
      LANG: "en_US.UTF-8",
      ANTHROPIC_API_KEY: "sk-tequio",
      CLAUDE_CONFIG_DIR: "/b/.claude",
      CLAUDE_AGENT_SDK_CLIENT_APP: "tequio/0.1.0",
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    });
  });
});
