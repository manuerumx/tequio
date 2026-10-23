import { vi } from "vitest";

// Tests must never spend API credit: no key in the environment, and the real
// SDK query() is replaced with one that fails loudly if anything reaches it.
delete process.env.TEQUIO_ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    throw new Error("The real Agent SDK query() was called from a test. Inject queryFn instead.");
  },
}));
