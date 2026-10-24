/** The body a new card starts with. Shared by the CLI and the board's New card dialog. */
export const CARD_BODY_TEMPLATE = `## Goal
Describe the outcome you want.

## Acceptance criteria
- A criterion the result can be checked against

## Context
Links, constraints, files.
`;

const TEMPLATE_LINES = new Set(CARD_BODY_TEMPLATE.split("\n").map((l) => l.trim()));

/** Whether the body says more than the template: false when it is empty or only the template's headings and hints. */
export function taskWritten(body: string): boolean {
  return body.split("\n").some((l) => {
    const line = l.trim();
    return line !== "" && line !== "-" && !TEMPLATE_LINES.has(line) && !/^#+\s/.test(line);
  });
}
