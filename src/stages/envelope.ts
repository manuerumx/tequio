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

/** Actions Tequio's rules forbid every stage; a criterion that needs one is left for the person. */
export const PERSON_ACTIONS = ["push", "publish", "send", "purchase", "submit", "delete"] as const;
export type PersonAction = (typeof PERSON_ACTIONS)[number];

export const VerifyEnvelopeSchema = StageEnvelopeSchema.extend({
  verdict: z.enum(["pass", "fail"]).describe('"pass" only if every acceptance criterion passes, not counting criteria left for the person (needs_person)'),
  criteria: z
    .array(
      z.object({
        criterion: z.string().describe("The acceptance criterion, quoted from the card"),
        pass: z.boolean(),
        evidence: z.string().describe("Where in result.md it is met, or what is missing"),
        needs_person: z
          .object({
            action: z.enum(PERSON_ACTIONS).describe("The forbidden action the criterion needs"),
            todo: z.string().describe("What the person must do themselves, concretely (e.g. the exact command)"),
          })
          .optional()
          .describe("Only for a criterion that can be met solely by an action Tequio's rules forbid (git push, publishing, sending, buying, submitting, deleting). Set pass to false."),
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
