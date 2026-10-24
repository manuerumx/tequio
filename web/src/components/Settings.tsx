import { useEffect, useState } from "react";
import type { CardView, RepoOption } from "../../../src/shared/api-types";
import { api } from "../api";
import { usd } from "../format";
import type { Notify } from "./ActionPanel";

export function BudgetEditor({ card, notify, submitLabel = "Save budget" }: { card: CardView; notify: Notify; submitLabel?: string }) {
  const [turns, setTurns] = useState(String(card.budget.maxTurns));
  const [dollars, setDollars] = useState(String(card.budget.maxUsd));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setTurns(String(card.budget.maxTurns));
    setDollars(String(card.budget.maxUsd));
  }, [card.budget.maxTurns, card.budget.maxUsd]);

  const t = Number(turns);
  const d = Number(dollars);
  const valid = Number.isInteger(t) && t > 0 && Number.isFinite(d) && d > 0;
  const unchanged = t === card.budget.maxTurns && d === card.budget.maxUsd;
  return (
    <form
      className="budget"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        api
          .settings(card.id, { budget: { maxTurns: t, maxUsd: d } })
          .then((r) => notify(r.message, "ok"), (err: Error) => notify(err.message, "error"))
          .finally(() => setBusy(false));
      }}
    >
      <span className="budget__used">
        Used {card.turns} turns, {usd(card.costUsd)}
      </span>
      <label>
        Max turns
        <input type="number" min={1} step={1} inputMode="numeric" value={turns} onChange={(e) => setTurns(e.target.value)} />
      </label>
      <label>
        Max USD
        <input type="number" min={0.01} step={0.01} inputMode="decimal" value={dollars} onChange={(e) => setDollars(e.target.value)} />
      </label>
      <button type="submit" className="btn btn--primary" disabled={busy || !valid || unchanged}>
        {submitLabel}
      </button>
    </form>
  );
}

/** Who runs one stage of a card: Claude, or one of the allowed free OpenCode models. */
export function StageExecutorPicker({ card, stage, models, notify }: { card: CardView; stage: "research" | "implement"; models: string[]; notify: Notify }) {
  const value = stage === "research" ? card.researchExecutor : card.implementExecutor;
  return (
    <label className="repo-picker">
      {stage === "research" ? "Research" : "Implement"} runs on
      <select
        value={value}
        onChange={(e) =>
          api
            .settings(card.id, stage === "research" ? { researchExecutor: e.target.value } : { implementExecutor: e.target.value })
            .then((r) => notify(r.message, "ok"), (err: Error) => notify(err.message, "error"))
        }
      >
        <option value="claude">Claude</option>
        {models.map((m) => (
          <option key={m} value={m}>
            {m.replace(/^opencode\//, "OpenCode · ")}
          </option>
        ))}
        {value !== "claude" && !models.includes(value) && <option value={value}>{value} (not allowed)</option>}
      </select>
    </label>
  );
}

/** A code card's repo, while it can still change (Backlog or Ready). */
export function RepoPicker({ card, repos, notify }: { card: CardView; repos: RepoOption[]; notify: Notify }) {
  const listed = repos.some((r) => r.label === card.repo);
  return (
    <label className="repo-picker">
      Repo
      <select
        value={listed ? (card.repo ?? "") : ""}
        onChange={(e) =>
          api.settings(card.id, { repo: e.target.value }).then((r) => notify(r.message, "ok"), (err: Error) => notify(err.message, "error"))
        }
      >
        {!listed && <option value="">{card.repo ? `${card.repo} (not on repos.allow)` : "Choose a repo"}</option>}
        {repos.map((r) => (
          <option key={r.label} value={r.label}>
            {r.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function GateToggle({ card, defaultOn, notify }: { card: CardView; defaultOn: boolean; notify: Notify }) {
  const options: { value: boolean | null; label: string }[] = [
    { value: null, label: `Default (${defaultOn ? "on" : "off"})` },
    { value: true, label: "On" },
    { value: false, label: "Off" },
  ];
  return (
    <fieldset className="segmented">
      <legend>Plan approval gate</legend>
      {options.map((o) => (
        <label key={String(o.value)} className={card.gatePlan === o.value ? "segmented__on" : ""}>
          <input
            type="radio"
            name={`gate-${card.id}`}
            checked={card.gatePlan === o.value}
            onChange={() =>
              api.settings(card.id, { gatePlan: o.value }).then((r) => notify(r.message, "ok"), (err: Error) => notify(err.message, "error"))
            }
          />
          {o.label}
        </label>
      ))}
    </fieldset>
  );
}
