import { useEffect, useRef, useState } from "react";
import type { RepoOption } from "../../../src/shared/api-types";
import { CARD_BODY_TEMPLATE, taskWritten } from "../../../src/shared/templates";
import { api } from "../api";
import type { Notify } from "./ActionPanel";

type NewType = "research" | "code" | "browse" | "mixed";

const TYPES: { value: NewType; label: string; hint: string }[] = [
  { value: "research", label: "Research", hint: "A report from the web, published to your notes vault." },
  { value: "code", label: "Code", hint: "A change on its own branch in a worktree of the repo. Tequio commits locally; it pushes only if you open a pull request at Review." },
  { value: "browse", label: "Browse", hint: "A task done in Tequio's browser profile. Submits, sends and purchases stop for your OK." },
  { value: "mixed", label: "Mixed", hint: "A code change that can also use the browser, e.g. to check a local dev server." },
];
const PLACEHOLDERS: Record<NewType, string> = {
  research: "Compare vector databases for Distill",
  code: "Add CSV export to the reports page",
  browse: "Collect this month's invoices from the billing portal",
  mixed: "Fix the login form and check it at localhost:3000",
};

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
  const [body, setBody] = useState("");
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

  const withRepo = type === "code" || type === "mixed";
  const needsRepo = withRepo && !repo;
  const unwritten = !taskWritten(body);

  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="new-card-title">
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          api
            .create({ title: title.trim(), body, ready, type, ...(withRepo ? { repo } : {}) })
            .then((card) => {
              notify(`Created card ${card.id}${ready ? " in Ready" : ""}.`, "ok");
              setTitle("");
              setBody("");
              setReady(false);
              onCreated(card.id);
            }, (err: Error) => notify(err.message, "error"))
            .finally(() => setBusy(false));
        }}
      >
        <h2 id="new-card-title">New card</h2>
        <fieldset className="segmented">
          <legend>Type</legend>
          {TYPES.map((t) => (
            <label key={t.value} className={type === t.value ? "segmented__on" : ""}>
              <input type="radio" name="new-card-type" checked={type === t.value} onChange={() => setType(t.value)} />
              {t.label}
            </label>
          ))}
        </fieldset>
        <p className="muted small">{TYPES.find((t) => t.value === type)!.hint}</p>
        {withRepo &&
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
            placeholder={PLACEHOLDERS[type]}
          />
        </label>
        <label>
          Task
          <textarea rows={12} value={body} onChange={(e) => setBody(e.target.value)} placeholder={CARD_BODY_TEMPLATE} />
        </label>
        <label className="check">
          <input type="checkbox" checked={ready} onChange={(e) => setReady(e.target.checked)} />
          Add to Ready (the dispatcher starts it)
        </label>
        {ready && unwritten && (
          <p className="notice notice--attention" role="status">
            The task is empty, so the agents would only have the title. Write the goal and acceptance criteria, or leave it in Backlog for now.
          </p>
        )}
        <div className="dialog__actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || !title.trim() || needsRepo}>
            {ready && unwritten ? "Create and run anyway" : "Create card"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
