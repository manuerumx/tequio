import { useEffect, useRef, useState } from "react";
import type { CardDetail, RepoOption, RunFile } from "../../../src/shared/api-types";
import { api, ApiError } from "../api";
import { COLUMN_LABELS, timeAgo, usd, WAITING_LABELS } from "../format";
import { ActionPanel, type Notify } from "./ActionPanel";
import { Markdown, Notice } from "./bits";
import { LogTail } from "./LogTail";
import { CompareTab } from "./CompareTab";
import { BudgetEditor, GateToggle, RepoPicker, StageExecutorPicker } from "./Settings";

type Tab = "card" | "outputs" | "progress" | "log" | "compare";

function useFile(cardId: string, name: string | null, refreshKey: number): { text: string | null; error: string | null } {
  const [state, setState] = useState<{ text: string | null; error: string | null }>({ text: null, error: null });
  useEffect(() => {
    if (!name) return setState({ text: null, error: null });
    let live = true;
    api.file(cardId, name).then(
      (text) => live && setState({ text, error: null }),
      (err: Error) => live && setState({ text: null, error: err.message }),
    );
    return () => {
      live = false;
    };
  }, [cardId, name, refreshKey]);
  return state;
}

function BodyEditor({ detail, notify }: { detail: CardDetail; notify: Notify }) {
  const [text, setText] = useState(detail.body);
  const [base, setBase] = useState({ body: detail.body, hash: detail.bodyHash });
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const dirty = text !== base.body;
  const changedOnDisk = detail.bodyHash !== base.hash;

  // Take edits made elsewhere when there's nothing unsaved here.
  useEffect(() => {
    if (!dirty && changedOnDisk) {
      setText(detail.body);
      setBase({ body: detail.body, hash: detail.bodyHash });
    }
  }, [detail.body, detail.bodyHash, dirty, changedOnDisk]);

  const save = async () => {
    setSaving(true);
    try {
      const updated = await api.saveBody(detail.id, text, base.hash);
      setBase({ body: updated.body, hash: updated.bodyHash });
      setText(updated.body);
      notify("Card saved.", "ok");
    } catch (err) {
      notify((err as Error).message, "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="body-editor">
      {dirty && changedOnDisk && (
        <Notice tone="error">
          This card was changed elsewhere while you were editing.{" "}
          <button
            type="button"
            className="link"
            onClick={() => {
              setText(detail.body);
              setBase({ body: detail.body, hash: detail.bodyHash });
            }}
          >
            Discard my edits and load it
          </button>
        </Notice>
      )}
      <div className="body-editor__bar">
        <span className="pill-group" role="tablist" aria-label="Body view">
          <button type="button" role="tab" aria-selected={!preview} className={`pill${!preview ? " pill--on" : ""}`} onClick={() => setPreview(false)}>
            Edit
          </button>
          <button type="button" role="tab" aria-selected={preview} className={`pill${preview ? " pill--on" : ""}`} onClick={() => setPreview(true)}>
            Preview
          </button>
        </span>
        <span className="spacer" />
        {dirty && (
          <button type="button" className="btn" onClick={() => setText(base.body)} disabled={saving}>
            Revert
          </button>
        )}
        <button type="button" className="btn btn--primary" onClick={() => void save()} disabled={!dirty || saving || changedOnDisk}>
          Save
        </button>
      </div>
      {preview ? (
        <Markdown text={text} />
      ) : (
        <textarea
          className="body-editor__text"
          aria-label="Card body"
          value={text}
          spellCheck
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
              e.preventDefault();
              if (dirty && !changedOnDisk) void save();
            }
          }}
        />
      )}
    </div>
  );
}

function Outputs({ detail, refreshKey }: { detail: CardDetail; refreshKey: number }) {
  const files = detail.files.filter((f) => f.kind !== "progress");
  const latest = [...files].filter((f) => f.kind === "output").pop() ?? files[0] ?? null;
  const [name, setName] = useState<string | null>(latest?.name ?? null);
  useEffect(() => {
    if (!name || !files.some((f) => f.name === name)) setName(latest?.name ?? null);
  }, [files.map((f) => f.name).join(","), name, latest?.name]);
  const { text, error } = useFile(detail.id, name, refreshKey);
  if (files.length === 0) return <p className="muted">No stage has written output yet.</p>;
  const primary = (f: RunFile) => f.kind === "output" || f.kind === "branch";
  const label = (f: RunFile) => (primary(f) ? f.name : `${f.name.replace(".md", "")}`);
  return (
    <div className="outputs">
      <div className="outputs__files" role="tablist" aria-label="Output files">
        {files.map((f) => (
          <button key={f.name} type="button" role="tab" aria-selected={f.name === name} className={`pill${f.name === name ? " pill--on" : ""}${primary(f) ? "" : " pill--quiet"}`} onClick={() => setName(f.name)}>
            {label(f)}
          </button>
        ))}
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      {text !== null && <Markdown text={text} className="markdown--doc" cardId={detail.id} />}
    </div>
  );
}

function Progress({ detail, refreshKey }: { detail: CardDetail; refreshKey: number }) {
  const has = detail.files.some((f) => f.name === "PROGRESS.md");
  const { text } = useFile(detail.id, has ? "PROGRESS.md" : null, refreshKey);
  if (!has) return <p className="muted">Nothing has run yet.</p>;
  return text === null ? null : <Markdown text={text} className="markdown--doc" />;
}

export function Drawer(props: {
  id: string;
  refreshKey: number;
  defaultGatePlan: boolean;
  repos: RepoOption[];
  opencodeModels: string[];
  onClose: () => void;
  notify: Notify;
}) {
  const [detail, setDetail] = useState<CardDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [tab, setTab] = useState<Tab>("card");
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDetail(null);
    setMissing(false);
    setTab("card");
    closeRef.current?.focus();
  }, [props.id]);

  useEffect(() => {
    let live = true;
    api.card(props.id).then(
      (d) => live && setDetail(d),
      (err) => live && err instanceof ApiError && err.status === 404 && setMissing(true),
    );
    return () => {
      live = false;
    };
  }, [props.id, props.refreshKey]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !(e.target instanceof HTMLTextAreaElement) && props.onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onClose]);

  const tabs: { id: Tab; label: string }[] = [
    { id: "card", label: "Card" },
    { id: "outputs", label: `Outputs${detail ? ` (${detail.files.filter((f) => f.kind === "output").length})` : ""}` },
    { id: "progress", label: "Progress" },
    { id: "log", label: "Log" },
    ...(detail?.type === "research" ? [{ id: "compare" as const, label: "Compare" }] : []),
  ];

  return (
    <aside className="drawer" aria-label={`Card ${props.id}`}>
      <header className="drawer__head">
        <div className="drawer__title">
          <span className="tile__id">{props.id}</span>
          <h2>{detail?.title ?? (missing ? "Card not found" : "Loading…")}</h2>
        </div>
        <button ref={closeRef} type="button" className="btn btn--icon" aria-label="Close" onClick={props.onClose}>
          ✕
        </button>
      </header>
      {detail && (
        <>
          <dl className="facts">
            <div>
              <dt>Status</dt>
              <dd>
                {COLUMN_LABELS[detail.status]}
                {detail.waitingFor ? ` · ${WAITING_LABELS[detail.waitingFor]}` : ""}
              </dd>
            </div>
            <div>
              <dt>Stage</dt>
              <dd>{detail.stage ?? "—"}</dd>
            </div>
            <div>
              <dt>Spend</dt>
              <dd>
                {usd(detail.costUsd)} / {usd(detail.budget.maxUsd)} · {detail.turns}/{detail.budget.maxTurns} turns
              </dd>
            </div>
            <div>
              <dt>Updated</dt>
              <dd>{timeAgo(detail.updatedAt)}</dd>
            </div>
            {detail.repo && (
              <div>
                <dt>Repo</dt>
                <dd title={detail.code?.repo ?? detail.repo}>{detail.repo}</dd>
              </div>
            )}
            {detail.code && (
              <div>
                <dt>Branch</dt>
                <dd title={`Worktree: ${detail.code.worktree}${detail.code.worktreeExists ? "" : " (removed)"}`}>
                  {detail.code.branch} <span className="muted">from {detail.code.base.slice(0, 8)}</span>
                </dd>
              </div>
            )}
          </dl>
          <ActionPanel card={detail} notify={props.notify} />
          <nav className="tabs" role="tablist" aria-label="Card views">
            {tabs.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`tab${tab === t.id ? " tab--on" : ""}`} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </nav>
          <div className="drawer__body">
            {tab === "card" && (
              <>
                <BodyEditor key={detail.id} detail={detail} notify={props.notify} />
                <section className="settings">
                  <h3>Settings</h3>
                  {detail.type === "code" && (detail.status === "backlog" || detail.status === "ready") && (
                    <RepoPicker card={detail} repos={props.repos} notify={props.notify} />
                  )}
                  {(detail.type === "research" || detail.type === "code") && (
                    <>
                      <StageExecutorPicker card={detail} stage="research" models={props.opencodeModels} notify={props.notify} />
                      <StageExecutorPicker card={detail} stage="implement" models={props.opencodeModels} notify={props.notify} />
                      {detail.implementExecutor !== "claude" && detail.type === "code" && (
                        <p className="muted small">OpenCode's shell isn't sandboxed: Tequio checks each command against its stop list, but there is no network block or read protection.</p>
                      )}
                    </>
                  )}
                  <GateToggle card={detail} defaultOn={props.defaultGatePlan} notify={props.notify} />
                  {detail.waitingFor !== "budget" && <BudgetEditor card={detail} notify={props.notify} />}
                  <p className="muted small">File: {detail.path}</p>
                </section>
              </>
            )}
            {tab === "outputs" && <Outputs detail={detail} refreshKey={props.refreshKey} />}
            {tab === "progress" && <Progress detail={detail} refreshKey={props.refreshKey} />}
            {tab === "compare" && <CompareTab detail={detail} models={props.opencodeModels} notify={props.notify} refreshKey={props.refreshKey} />}
            {tab === "log" && <LogTail cardId={detail.id} stages={detail.logs} current={detail.status === "in_progress" ? detail.stage : null} />}
          </div>
        </>
      )}
      {missing && <p className="muted drawer__body">This card no longer exists.</p>}
    </aside>
  );
}
