import { useEffect, useState } from "react";
import type { CardView } from "../../../src/shared/api-types";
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
