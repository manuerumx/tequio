import { useEffect, useState } from "react";
import type { CardDetail, CompareRun } from "../../../src/shared/api-types";
import { api } from "../api";
import type { Notify } from "./ActionPanel";
import { Markdown, Notice } from "./bits";

/** `tequio compare` on the board: start a run, pick one, read the summary and both outputs side by side. */
export function CompareTab({ detail, models, notify, refreshKey }: { detail: CardDetail; models: string[]; notify: Notify; refreshKey: number }) {
  const [runs, setRuns] = useState<CompareRun[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [model, setModel] = useState(detail.researchExecutor.startsWith("opencode/") ? detail.researchExecutor : (models[0] ?? ""));
  const [files, setFiles] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    api.compares(detail.id).then((r) => {
      if (!live) return;
      setRuns(r);
      setSelected((s) => (s && r.some((x) => x.name === s) ? s : (r[0]?.name ?? null)));
    }, (err: Error) => notify(err.message, "error"));
    return () => {
      live = false;
    };
  }, [detail.id, refreshKey, tick, notify]);

  const running = runs?.some((r) => r.running) ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setTick((t) => t + 1), 3000);
    return () => clearInterval(timer);
  }, [running]);

  const run = runs?.find((r) => r.name === selected);
  useEffect(() => {
    if (!run) return setFiles({});
    let live = true;
    Promise.all(run.files.map((f) => api.compareFile(detail.id, run.name, f).then((t) => [f, t] as const))).then(
      (entries) => live && setFiles(Object.fromEntries(entries)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [detail.id, run?.name, run?.files.join(",")]);

  if (detail.type !== "research") return <p className="muted">Compare runs Research of research cards only.</p>;
  return (
    <div className="compare">
      <form
        className="compare__start"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          api
            .compare(detail.id, model || undefined)
            .then((r) => {
              notify(r.message, "ok");
              setTick((t) => t + 1);
            }, (err: Error) => notify(err.message, "error"))
            .finally(() => setBusy(false));
        }}
      >
        <label>
          OpenCode model
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="btn btn--primary" disabled={busy || running || !models.length}>
          Run compare
        </button>
        <span className="muted small">Runs this card's Research on Claude (a few cents) and on the free model, without moving the card.</span>
      </form>
      {runs && runs.length === 0 && <p className="muted">No compares yet.</p>}
      {runs && runs.length > 0 && (
        <div className="outputs__files" role="tablist" aria-label="Compare runs">
          {runs.map((r) => (
            <button key={r.name} type="button" role="tab" aria-selected={r.name === selected} className={`pill${r.name === selected ? " pill--on" : ""}`} onClick={() => setSelected(r.name)}>
              {r.name}
              {r.running ? " · running" : ""}
            </button>
          ))}
        </div>
      )}
      {run?.running && <Notice tone="info">Running both executors now; this updates when they finish.</Notice>}
      {files["compare.md"] && <Markdown text={files["compare.md"]} className="markdown--doc" />}
      {(files["research.claude.md"] || files["research.opencode.md"]) && (
        <div className="compare__sides">
          <section>
            <h3>Claude</h3>
            <Markdown text={files["research.claude.md"] ?? "(not written)"} className="markdown--doc" />
          </section>
          <section>
            <h3>OpenCode</h3>
            <Markdown text={files["research.opencode.md"] ?? "(not written)"} className="markdown--doc" />
          </section>
        </div>
      )}
    </div>
  );
}
