import { useEffect, useRef, useState } from "react";
import type { RepoOption } from "../../../src/shared/api-types";
import { CARD_BODY_TEMPLATE } from "../../../src/shared/templates";
import { api } from "../api";
import type { Notify } from "./ActionPanel";

type NewType = "research" | "code";

export function NewCardDialog({
  open,
  repos,
  onClose,
  onCreated,
  notify,
}: {
  open: boolean;
  repos: RepoOption[];
  onClose: () => void;
  onCreated: (id: string) => void;
  notify: Notify;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState(CARD_BODY_TEMPLATE);
  const [type, setType] = useState<NewType>("research");
  const [repo, setRepo] = useState(repos[0]?.label ?? "");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal?.();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!repos.some((r) => r.label === repo)) setRepo(repos[0]?.label ?? "");
  }, [repos, repo]);

  const needsRepo = type === "code" && !repo;

  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="new-card-title">
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          api
            .create({ title: title.trim(), body, ready, type, ...(type === "code" ? { repo } : {}) })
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
        <h2 id="new-card-title">New card</h2>
        <fieldset className="segmented">
          <legend>Type</legend>
          {(["research", "code"] as const).map((t) => (
            <label key={t} className={type === t ? "segmented__on" : ""}>
              <input type="radio" name="new-card-type" checked={type === t} onChange={() => setType(t)} />
              {t === "research" ? "Research" : "Code"}
            </label>
          ))}
        </fieldset>
        {type === "code" &&
          (repos.length ? (
            <label>
              Repo
              <select value={repo} onChange={(e) => setRepo(e.target.value)}>
                {repos.map((r) => (
                  <option key={r.label} value={r.label}>
                    {r.label}
                  </option>
                ))}
              </select>
              <span className="muted small">
                The card works on its own branch in a worktree of this repo. Tequio commits locally and never pushes.
              </span>
            </label>
          ) : (
            <p className="notice notice--attention">No repos are allowed yet. Add one under repos.allow in config.yaml, then reopen this dialog.</p>
          ))}
        <label>
          Title
          <input
            autoFocus
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={type === "code" ? "Add CSV export to the reports page" : "Compare vector databases for Distill"}
          />
        </label>
        <label>
          Task
          <textarea rows={12} value={body} onChange={(e) => setBody(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={ready} onChange={(e) => setReady(e.target.checked)} />
          Add to Ready (the dispatcher starts it)
        </label>
        <p className="muted small">Browser cards arrive in a later milestone.</p>
        <div className="dialog__actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || !title.trim() || needsRepo}>
            Create card
          </button>
        </div>
      </form>
    </dialog>
  );
}
