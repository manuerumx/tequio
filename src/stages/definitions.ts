import type { z } from "zod";
import type { Capability } from "../executors/types.js";
import type { CardType, Stage } from "../types.js";
import { StageEnvelopeSchema, VerifyEnvelopeSchema } from "./envelope.js";

export interface StageDefinition {
  stage: Stage;
  /** File in the run folder the stage's output_markdown is saved to. */
  outputFile: string;
  /** Earlier stage outputs included in the prompt, in order. */
  inputs: Stage[];
  schema: z.ZodType;
  /** Subdirectory of the run folder the stage may write scratch files to (not for code cards, which write their worktree). */
  scratchDir?: string;
  capabilities(type: CardType): Capability[];
}

const OUTPUT_FILES: Record<Stage, string> = {
  research: "research.md",
  plan: "plan.md",
  implement: "result.md",
  verify: "verify.md",
};

export const STAGE_DEFINITIONS: Record<Stage, StageDefinition> = {
  research: {
    stage: "research",
    outputFile: OUTPUT_FILES.research,
    inputs: [],
    schema: StageEnvelopeSchema,
    capabilities: (type) => {
      const caps: Capability[] = ["read_files", "web_search", "web_fetch"];
      if (type === "browse" || type === "mixed") caps.push("browser");
      return caps;
    },
  },
  plan: {
    stage: "plan",
    outputFile: OUTPUT_FILES.plan,
    inputs: ["research"],
    schema: StageEnvelopeSchema,
    capabilities: () => ["read_files"],
  },
  implement: {
    stage: "implement",
    outputFile: OUTPUT_FILES.implement,
    inputs: ["research", "plan"],
    schema: StageEnvelopeSchema,
    scratchDir: "work",
    capabilities: (type) => {
      // Code changes come from the worktree and the plan; the shell has no network either.
      if (type === "code") return ["read_files", "write_files", "bash"];
      if (type === "mixed") return ["read_files", "write_files", "bash", "browser"];
      // A browser task is done in the browser; its notes go to work/.
      if (type === "browse") return ["read_files", "write_files", "browser"];
      return ["read_files", "write_files", "web_search", "web_fetch"];
    },
  },
  verify: {
    stage: "verify",
    outputFile: OUTPUT_FILES.verify,
    inputs: ["research", "plan", "implement"],
    schema: VerifyEnvelopeSchema,
    capabilities: (type) => {
      if (type === "code") return ["read_files", "bash"];
      if (type === "mixed") return ["read_files", "bash", "browser_read"];
      if (type === "browse") return ["read_files", "browser_read"];
      return ["read_files"];
    },
  },
};

export function outputFileFor(stage: Stage): string {
  return OUTPUT_FILES[stage];
}
