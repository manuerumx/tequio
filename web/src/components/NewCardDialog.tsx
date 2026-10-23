import { useEffect, useRef, useState } from "react";
import { CARD_BODY_TEMPLATE } from "../../../src/shared/templates";
import { api } from "../api";
import type { Notify } from "./ActionPanel";

export function NewCardDialog({ open, onClose, onCreated, notify }: { open: boolean; onClose: () => void; onCreated: (id: string) => void; notify: Notify }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState(CARD_BODY_TEMPLATE);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal?.();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="new-card-title">
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          api
            .create({ title: title.trim(), body, ready })
            .then((card) => {
              notify(`Created card ${card.id}${ready ? " in Ready" : ""}.`, "ok");
              setTitle("");
              setBody(CARD_BODY_TEMPLATE);
              setReady(false);
              onCreated(card.id);
            }, (err: Error) => notify(err.message, "error"))
            .finally(() => setBusy(false));
        }}
      >
        <h2 id="new-card-title">New research card</h2>
        <label>
          Title
          <input autoFocus required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Compare vector databases for Distill" />
        </label>
        <label>
          Task
          <textarea rows={12} value={body} onChange={(e) => setBody(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={ready} onChange={(e) => setReady(e.target.checked)} />
          Add to Ready (the dispatcher starts it)
        </label>
        <p className="muted small">Code and browser cards arrive in later milestones.</p>
        <div className="dialog__actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || !title.trim()}>
            Create card
          </button>
        </div>
      </form>
    </dialog>
  );
}
