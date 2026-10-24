/**
 * Criteria left for the person. Some acceptance criteria can only be met by
 * an action Tequio never takes (git push, publishing, sending email), so no
 * Implement retry can meet them. Verify flags those with needs_person, and
 * Tequio accepts the flag only where that action really is out of reach for
 * the card's type: a browse card can submit or send once the person allows it.
 */
import type { CardType } from "../types.js";
import { PERSON_ACTIONS, type PersonAction, type VerifyEnvelope } from "./envelope.js";

export const PERSON_ACTIONS_BY_TYPE: Record<CardType, readonly PersonAction[]> = {
  research: PERSON_ACTIONS,
  code: PERSON_ACTIONS,
  // Its browser can submit, send, buy or delete with Allow once; the shell can't push or publish.
  mixed: ["push", "publish"],
  browse: [],
};

export interface LeftForPerson {
  criterion: string;
  action: PersonAction;
  todo: string;
}

export interface VerifyJudgement {
  /** Every criterion passes except ones left for the person, and (code cards) every test exited 0. */
  pass: boolean;
  left: LeftForPerson[];
  /** Flags Tequio didn't accept, as PROGRESS.md lines; those criteria count as failures. */
  rejected: string[];
}

export function judgeVerify(envelope: VerifyEnvelope, type: CardType): VerifyJudgement {
  const allowed = PERSON_ACTIONS_BY_TYPE[type];
  const left: LeftForPerson[] = [];
  const rejected: string[] = [];
  let failures = 0;
  for (const c of envelope.criteria) {
    if (c.pass) continue;
    const flag = c.needs_person;
    if (flag && allowed.includes(flag.action)) {
      left.push({ criterion: c.criterion, action: flag.action, todo: flag.todo });
      continue;
    }
    if (flag) rejected.push(`"${c.criterion}" was flagged as needing the person (${flag.action}), but a ${type} card can do that with your approval, so it counts as a failure.`);
    failures += 1;
  }
  const testsPass = (envelope.tests ?? []).every((t) => t.exit_code === 0);
  // Verify's "pass" stands unless it counted on a flag Tequio rejects; its "fail" stands unless
  // the only failures are criteria left for the person.
  const pass = envelope.verdict === "pass" ? rejected.length === 0 : failures === 0 && left.length > 0 && testsPass;
  return { pass, left, rejected };
}

export function leftForPersonText(left: LeftForPerson[]): string {
  return left.map((l) => `- ${l.criterion}: ${l.todo}`).join("\n");
}
