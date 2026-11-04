import { useState } from "react";
import type { ActionName, CardView, DraftsPreview, PrPreview, RunFile } from "../../../src/shared/api-types";
import { api } from "../api";
import { ConfirmButton, Markdown, Notice, TextAction, useFile } from "./bits";
import { BudgetEditor } from "./Settings";

export type Notify = (message: string, tone?: "ok" | "error") => void;

/** Criteria only the person can meet (Tequio's agents never push, publish or send), with what to do. */
function LeftForYou({ card }: { card: CardView }) {
  if (!card.leftForYou.length) return null;
  return (
    <div className="notice notice--attention left-for-you" data-testid="left-for-you">
      <strong>Left for you</strong> (Tequio never does these):
      <ul>
        {card.leftForYou.map((l) => (
          <li key={l.criterion}>
            {l.criterion}: <span className="left-for-you__todo">{l.todo}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The output a gate asks you to decide on, shown above the buttons so you read it before you approve. */
function GateDoc({ cardId, name, refreshKey }: { cardId: string; name: string; refreshKey: number }) {
  const { text, error } = useFile(cardId, name, refreshKey);
  return (
    <section className="gate-doc" aria-label={name} data-testid="gate-doc">
      <span className="gate-doc__name">{name}</span>
      {error ? (
        <Notice tone="error">{error}</Notice>
      ) : text === null ? (
        <p className="muted small">Loading…</p>
      ) : (
        <Markdown text={text} className="markdown--doc gate-doc__text" cardId={cardId} />
      )}
    </section>
  );
}

/**
 * Push the branch and open a draft PR. Tequio does this itself, with your git
 * and gh, so the panel first shows exactly what will be sent and asks again.
 */
function PrAction({ card, notify, label }: { card: CardView; notify: Notify; label: string }) {
  const [preview, setPreview] = useState<PrPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const step = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  if (!preview) {
    return (
      <button type="button" className="btn" disabled={busy} onClick={() => void step(async () => setPreview(await api.prPreview(card.id)))}>
        {busy ? "Checking…" : label}
      </button>
    );
  }
  return (
    <div className="pr-preview" data-testid="pr-preview">
      <Notice tone="attention">
        Tequio will push <code>{preview.branch}</code> ({preview.commits} {preview.commits === 1 ? "commit" : "commits"}) to {preview.remote} ({preview.remoteUrl}) and open a
        draft pull request on {preview.repo} into {preview.base ?? "the default branch"}
        {preview.approves ? ", then approve the card" : ""}. It uses your own git and gh login.
      </Notice>
      <div className="pr-preview__title">
        <strong>{preview.title}</strong>
      </div>
      <Markdown text={preview.body} className="pr-preview__body" cardId={card.id} />
      <div className="panel__row">
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy}
          onClick={() =>
            void step(async () => {
              notify((await api.openPr(card.id)).message, "ok");
              setPreview(null);
            })
          }
        >
          {busy ? "Pushing…" : "Push and open draft PR"}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => setPreview(null)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Card drafts the agents wrote: how many are waiting, which were added, and the add button. */
function Drafts({ card, notify }: { card: CardView; notify: Notify }) {
  const [preview, setPreview] = useState<DraftsPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const d = card.drafts;
  if (!d) return null;
  const step = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  if (!preview) {
    return (
      <div className="drafts" data-testid="drafts">
        {d.added.length > 0 && <Notice tone="ok">Added to Backlog: {d.added.join(", ")}.</Notice>}
        {d.pending + d.invalid > 0 && (
          <div className="panel__row">
            {card.canAddDrafts && (
              <button type="button" className="btn" disabled={busy} onClick={() => void step(async () => setPreview(await api.draftsPreview(card.id)))}>
                {busy ? "Checking…" : `Add ${plural(d.pending, "draft card", "draft cards")} to Backlog…`}
              </button>
            )}
            {d.invalid > 0 && <span className="muted small">{plural(d.invalid, "draft has", "drafts have")} problems and can't be added.</span>}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="drafts-preview" data-testid="drafts-preview">
      <Notice tone="attention">
        Tequio will add {plural(preview.cards.length, "card", "cards")} to the Backlog.
        {preview.renumbered ? " Some of the drafts' ids were taken, so they get the next free ids; references between them are updated." : ""}
      </Notice>
      <ul className="drafts-preview__list">
        {preview.cards.map((c) => (
          <li key={c.file}>
            <strong>{c.id}</strong>
            {c.from ? <span className="muted"> (was {c.from})</span> : null} {c.title}{" "}
            <span className="muted small">
              {c.type}
              {c.repo ? ` · ${c.repo}` : ""}
              {c.research !== "claude" || c.implement !== "claude" ? ` · Research ${c.research}, Implement ${c.implement}` : ""}
            </span>
          </li>
        ))}
      </ul>
      {preview.invalid.length > 0 && (
        <Notice tone="error">
          Left out:
          <ul className="drafts-preview__list">
            {preview.invalid.map((i) => (
              <li key={i.file}>
                <code>{i.file}</code>: {i.reason}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      <div className="panel__row">
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy}
          onClick={() =>
            void step(async () => {
              notify((await api.addDrafts(card.id)).message, "ok");
              setPreview(null);
            })
          }
        >
          {busy ? "Adding…" : `Add ${plural(preview.cards.length, "card", "cards")}`}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => setPreview(null)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * What the card needs from you right now, with the matching buttons.
 * `files`: the card's run files; at a gate, the output to decide on is shown inline.
 */
export function ActionPanel({ card, notify, files, refreshKey = 0 }: { card: CardView; notify: Notify; files?: RunFile[]; refreshKey?: number }) {
  const [busy, setBusy] = useState(false);
  const doc = (name: string) => (files?.some((f) => f.name === name) ? <GateDoc cardId={card.id} name={name} refreshKey={refreshKey} /> : null);
  const run = async (fn: () => Promise<{ message: string }>): Promise<boolean> => {
    setBusy(true);
    try {
      notify((await fn()).message, "ok");
      return true;
    } catch (err) {
      notify((err as Error).message, "error");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const act = (action: ActionName, text?: string) => run(() => api.action(card.id, action, text));

  if (card.status === "waiting" && card.waitingFor === "plan_approval") {
    const plan = doc("plan.md");
    return (
      <div className="panel" data-testid="panel-plan">
        <Notice tone="attention">The plan is ready for your approval.{plan ? "" : " Read it under Outputs → plan.md."}</Notice>
        {plan}
        <div className="panel__row">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void act("approve")}>
            Approve plan
          </button>
        </div>
        <TextAction label="Or ask for changes" placeholder="What should the plan do differently?" button="Revise plan" busy={busy} onSubmit={(t) => act("revise", t)} />
      </div>
    );
  }
  if (card.status === "waiting" && card.waitingFor === "answer") {
    return (
      <div className="panel" data-testid="panel-answer">
        <Notice tone="attention">
          <strong>{card.answerKind === "blocked" ? "Tequio stopped the agent:" : card.answerKind === "branch" ? "The worktree needs you:" : "The agent asks:"}</strong>
          <Markdown text={card.question ?? ""} />
        </Notice>
        <TextAction
          label="Your answer"
          placeholder={card.answerKind === "blocked" ? "e.g. Skip that; finish without it" : "Type your answer"}
          button="Send answer"
          primary
          busy={busy}
          onSubmit={(t) => act("answer", t)}
        />
        {card.answerKind === "blocked" && (
          <div className="panel__row">
            {card.canAllowOnce && (
              <ConfirmButton
                label="Allow once"
                confirm="Let the agent do exactly this action, once? Any other such action stops again."
                busy={busy}
                variant="plain"
                onConfirm={() => void act("allow")}
              />
            )}
            <ConfirmButton label="Cancel run" confirm="Cancel this run? It moves to Failed; Retry continues it." busy={busy} variant="danger" onConfirm={() => void act("cancel")} />
          </div>
        )}
      </div>
    );
  }
  if (card.status === "waiting" && card.waitingFor === "budget") {
    return (
      <div className="panel" data-testid="panel-budget">
        <Notice tone="attention">{card.question}</Notice>
        <BudgetEditor card={card} notify={notify} submitLabel="Raise budget and resume" />
      </div>
    );
  }
  if (card.status === "waiting" && card.waitingFor === "verify") {
    const findings = doc("verify.md");
    return (
      <div className="panel" data-testid="panel-verify">
        <Notice tone="attention">
          {card.question} {findings ? "The findings are below." : "The findings are under Outputs → verify.md."}
        </Notice>
        <LeftForYou card={card} />
        {findings}
        <TextAction label="Send it back to Implement" placeholder="What should change?" button="Send back" primary busy={busy} onSubmit={(t) => act("send-back", t)} />
        <div className="panel__row">
          <button type="button" className="btn" disabled={busy} onClick={() => void act("approve")}>
            Accept as is → Review
          </button>
        </div>
      </div>
    );
  }
  if (card.status === "waiting" && card.waitingFor === "executor") {
    return (
      <div className="panel" data-testid="panel-executor">
        <Notice tone="attention">{card.question}</Notice>
        <div className="panel__row">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void act("retry")}>
            Retry with OpenCode
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void act("use-claude")}>
            Run on Claude
          </button>
        </div>
      </div>
    );
  }
  if (card.status === "waiting") {
    return (
      <div className="panel">
        <Notice tone="attention">{card.question ?? "This card is waiting."} It stopped before Milestone 2 and can't be resumed; reset it to start over.</Notice>
      </div>
    );
  }
  if (card.status === "review") {
    const result = doc("result.md");
    const read =
      card.type === "code"
        ? `Read ${result ? "the result below" : "result.md"} and branch.md under Outputs`
        : result
          ? "Read the result below"
          : "Read result.md under Outputs";
    return (
      <div className="panel" data-testid="panel-review">
        <Notice tone="attention">
          {card.type === "code"
            ? `Verify passed. ${read}, then approve it or send it back. Approving removes the worktree and keeps ${card.branch ?? "the branch"} for you to merge.`
            : `Verify passed. ${read}, then approve it or send it back.`}
        </Notice>
        <LeftForYou card={card} />
        {result}
        <Drafts card={card} notify={notify} />
        <div className="panel__row">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void act("approve")}>
            Approve → Done
          </button>
          {card.canOpenPr && <PrAction card={card} notify={notify} label="Approve and open draft PR…" />}
        </div>
        <TextAction label="Or send it back to Implement" placeholder="What should change?" button="Send back" busy={busy} onSubmit={(t) => act("send-back", t)} />
      </div>
    );
  }
  if (card.status === "in_progress") {
    return (
      <div className="panel" data-testid="panel-running">
        <Notice tone="info">
          {card.running
            ? `Running ${card.stage ?? "the first stage"} now.`
            : card.waitingForBrowser
              ? `Waiting for the browser: ${card.waitingForBrowser} has it. It continues when the browser is free.`
              : "Queued; the dispatcher picks it up next."}
        </Notice>
        <div className="panel__row">
          <ConfirmButton label="Cancel run" confirm="Cancel this run? It moves to Failed; Retry continues it." busy={busy} variant="danger" onConfirm={() => void act("cancel")} />
        </div>
      </div>
    );
  }
  if (card.status === "failed") {
    return (
      <div className="panel" data-testid="panel-failed">
        <Notice tone="error">{card.error ?? "This card failed."}</Notice>
        <div className="panel__row">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void act("retry")}>
            Retry {card.stage ?? ""}
          </button>
          <ConfirmButton
            label="Reset"
            confirm={card.branch ? "Archive this run, remove its worktree and rename its branch (its commits are kept), then start over?" : "Archive this run and start over?"}
            busy={busy}
            variant="danger"
            onConfirm={() => void act("reset")}
          />
        </div>
      </div>
    );
  }
  if (card.status === "backlog" || card.status === "ready") {
    const to = card.status === "backlog" ? "ready" : "backlog";
    return (
      <div className="panel" data-testid={`panel-${card.status}`}>
        {card.taskWritten ? (
          <Notice tone="info">{card.status === "ready" ? "Queued. The dispatcher starts it when a slot is free." : "In the backlog. Move it to Ready to start it."}</Notice>
        ) : (
          <Notice tone="attention">
            {card.status === "ready"
              ? "Queued, but the task isn't written yet, so the agents only have the title. Move it back to Backlog to write it first."
              : "The task isn't written yet. Write the goal and acceptance criteria under Card below, then move it to Ready."}
          </Notice>
        )}
        <div className="panel__row">
          {to === "ready" && !card.taskWritten ? (
            <ConfirmButton label="Move to Ready" confirm="Run it on the title alone?" busy={busy} variant="plain" onConfirm={() => void run(() => api.move(card.id, to))} />
          ) : (
            <button type="button" className={`btn${to === "ready" ? " btn--primary" : ""}`} disabled={busy} onClick={() => void run(() => api.move(card.id, to))}>
              {to === "ready" ? "Move to Ready" : "Back to Backlog"}
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="panel" data-testid="panel-done">
      <Notice tone="ok">
        Done.
        {card.pr && (
          <>
            {" "}Draft pull request:{" "}
            <a href={card.pr.url} target="_blank" rel="noreferrer noopener">
              {card.pr.url}
            </a>
          </>
        )}
      </Notice>
      <Drafts card={card} notify={notify} />
      {card.canOpenPr && (
        <div className="panel__row">
          <PrAction card={card} notify={notify} label="Open draft PR…" />
        </div>
      )}
    </div>
  );
}
