import { useEffect, useRef, useState } from "react";
import type { LogLine, Stage } from "../../../src/shared/api-types";
import { subscribeLog } from "../api";

const MAX_LINES = 1000;

export function LogTail({ cardId, stages, current }: { cardId: string; stages: Stage[]; current: Stage | null }) {
  const [stage, setStage] = useState<Stage | null>(current ?? stages.at(-1) ?? null);
  const [lines, setLines] = useState<LogLine[]>([]);
  const box = useRef<HTMLOListElement>(null);
  const stick = useRef(true);

  // Follow the running stage as it advances.
  useEffect(() => {
    if (current) setStage(current);
  }, [current]);

  useEffect(() => {
    if (!stage) return;
    setLines([]);
    return subscribeLog(cardId, stage, (more) => setLines((prev) => [...prev, ...more].slice(-MAX_LINES)));
  }, [cardId, stage]);

  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);

  const available = [...new Set([...stages, ...(current ? [current] : [])])];
  if (!stage) return <p className="muted">No stage has run yet.</p>;
  return (
    <div className="log">
      <div className="log__stages" role="tablist" aria-label="Stage log">
        {available.map((s) => (
          <button key={s} type="button" role="tab" aria-selected={s === stage} className={`pill${s === stage ? " pill--on" : ""}`} onClick={() => setStage(s)}>
            {s}
          </button>
        ))}
      </div>
      <ol
        ref={box}
        className="log__lines"
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {lines.length === 0 && <li className="muted">Waiting for log lines…</li>}
        {lines.map((l, i) => (
          <li key={i} className={`log__line log__line--${l.kind}`}>
            {l.ts && <time dateTime={l.ts}>{new Date(l.ts).toLocaleTimeString()}</time>}
            <span>{l.text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
