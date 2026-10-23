import { z } from "zod";

export const StageEnvelopeSchema = z.object({
  status: z
    .enum(["done", "needs_input"])
    .describe('"done" when the stage is complete; "needs_input" only if you cannot continue without a human decision'),
  summary: z
    .string()
    .describe("2 to 6 lines for the card's running log: what you did, what you found, anything the next stage must know"),
  output_markdown: z
    .string()
    .describe("The complete stage document in Markdown. Tequio saves it as the stage's output file."),
  question: z
    .string()
    .optional()
    .describe('Required when status is "needs_input": one specific question for the person'),
});
export type StageEnvelope = z.infer<typeof StageEnvelopeSchema>;

export const VerifyEnvelopeSchema = StageEnvelopeSchema.extend({
  verdict: z.enum(["pass", "fail"]).describe('"pass" only if every acceptance criterion passes'),
  criteria: z
    .array(
      z.object({
        criterion: z.string().describe("The acceptance criterion, quoted from the card"),
        pass: z.boolean(),
        evidence: z.string().describe("Where in result.md it is met, or what is missing"),
      }),
    )
    .describe("One entry per acceptance criterion on the card"),
  tests: z
    .array(
      z.object({
        command: z.string().describe("The exact command you ran"),
        exit_code: z.number().int().nullable().describe("Its exit code, or null if it could not run"),
        summary: z.string().describe("Passed/failed counts and any failures, or why it could not run"),
      }),
    )
    .optional()
    .describe("Code cards: every test command you ran, in order. Required for code cards."),
});
export type VerifyEnvelope = z.infer<typeof VerifyEnvelopeSchema>;

export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // The Agent SDK validates with JSON Schema draft-07.
  return z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
}
