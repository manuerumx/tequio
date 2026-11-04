import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { STATUS_ORDER, type BoardResponse, type CardView, type SkippedFile } from "../../src/shared/api-types";
import { api, ApiError, subscribeBoard, type ConnectionState } from "./api";
import type { Notify } from "./components/ActionPanel";
import { Board } from "./components/Board";
import { Drawer } from "./components/Drawer";
import { NewCardDialog } from "./components/NewCardDialog";
import { SettingsPage } from "./components/SettingsPage";

interface Toast {
  id: number;
  text: string;
  tone: "ok" | "error";
}

const CARD_HASH = /^#\/card\/(\d+)$/;

function idFromHash(): string | null {
  return CARD_HASH.exec(window.location.hash)?.[1] ?? null;
}

const settingsInHash = () => window.location.hash === "#/settings";

export function App() {
  const [board, setBoard] = useState<BoardResponse | null>(null);
  const [cards, setCards] = useState<Map<string, CardView>>(new Map());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [selected, setSelected] = useState<string | null>(idFromHash());
  const [refreshKey, setRefreshKey] = useState(0);
  const [creating, setCreating] = useState(false);
  const [showSettings, setShowSettings] = useState(settingsInHash());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const hasSkippedRef = useRef(false);
  hasSkippedRef.current = (board?.skippedFiles.length ?? 0) > 0;
  const refreshTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // One drawer refresh per burst of file events (a stage writes several files at once).
  const refreshSoon = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => setRefreshKey((k) => k + 1), 150);
  }, []);

  const notify: Notify = useCallback((text, tone = "ok") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 8000 : 4000);
  }, []);

  const load = useCallback(() => {
    api.board().then(
      (b) => {
        setBoard(b);
        setCards(new Map(b.cards.map((c) => [c.id, c])));
        setLoadError(null);
      },
      (err: Error) => setLoadError(err instanceof ApiError ? err.message : `Can't reach the board: ${err.message}`),
    );
  }, []);

  useEffect(() => {
    load();
    return subscribeBoard(
      (e) => {
        // config.yaml changed (defaults, repos, models and its error banner come from it),
        // or a file in cards/ the board skips did: reload.
        if (e.type === "config" || e.type === "files") {
          load();
          return;
        }
        if (e.type === "card") {
          // A card that stopped parsing (null) or started again changes the skipped-files banner.
          if (!e.card || hasSkippedRef.current) load();
          setCards((prev) => {
            const next = new Map(prev);
            if (e.card) next.set(e.id, e.card);
            else next.delete(e.id);
            return next;
          });
        }
        if (e.id === selectedRef.current) refreshSoon();
      },
      (state) => {
        setConnection((prev) => {
          // Coming back after a drop: reload in case events were missed.
          if (state === "live" && prev !== "live") load();
          return state;
        });
      },
    );
  }, [load, refreshSoon]);

  useEffect(() => {
    const onHash = () => {
      setSelected(idFromHash());
      setShowSettings(settingsInHash());
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const openSettings = useCallback((on: boolean) => {
    setShowSettings(on);
    if (on) setSelected(null);
    const hash = on ? "#/settings" : "";
    if (window.location.hash !== hash) history.replaceState(null, "", hash || window.location.pathname);
  }, []);

  const open = useCallback((id: string | null) => {
    setShowSettings(false);
    setSelected(id);
    const hash = id ? `#/card/${id}` : "";
    if (window.location.hash !== hash) history.replaceState(null, "", hash || window.location.pathname);
  }, []);

  const onMove = useCallback(
    (id: string, to: "ready" | "backlog") => {
      // Optimistic: show the move now, put it back if the server refuses.
      const before = cards.get(id);
      if (before) setCards((prev) => new Map(prev).set(id, { ...before, status: to }));
      api.move(id, to).then(
        (r) => notify(to === "ready" && before && !before.taskWritten ? `${r.message} Its task isn't written yet, so the agents only have the title.` : r.message, "ok"),
        (err: Error) => {
          if (before) setCards((prev) => new Map(prev).set(id, before));
          notify(err.message, "error");
        },
      );
    },
    [cards, notify],
  );

  const list = useMemo(() => [...cards.values()], [cards]);
  // In board order, so the badge walks the Waiting column, then Review.
  const needsYou = useMemo(
    () =>
      list
        .filter((c) => c.needsYou)
        .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.id.localeCompare(b.id)),
    [list],
  );
  const attention = needsYou.length;
  const openNextNeedsYou = () => {
    const at = needsYou.findIndex((c) => c.id === selected);
    open(needsYou[(at + 1) % needsYou.length]!.id);
  };

  useEffect(() => {
    document.title = attention ? `(${attention}) Tequio` : "Tequio";
  }, [attention]);

  return (
    <div className={`app${selected ? " app--drawer" : ""}`}>
      <header className="topbar">
        <h1>Tequio</h1>
        <span className="topbar__root" title={board?.root}>
          {board?.root.split("/").slice(-2).join("/")}
        </span>
        <span className={`conn conn--${connection}`} role="status">
          {connection === "live" ? "Live" : connection === "connecting" ? "Connecting…" : "Offline"}
        </span>
        {attention > 0 && (
          <button type="button" className="badge badge--attention badge--button" onClick={openNextNeedsYou} title="Open the next card that needs you">
            {attention} need you
          </button>
        )}
        <span className="spacer" />
        <button
          type="button"
          className={`btn${showSettings ? " btn--active" : ""}`}
          aria-pressed={showSettings}
          onClick={() => openSettings(!showSettings)}
          title="Board settings (config.yaml)"
        >
          <span aria-hidden="true">⚙</span> Settings
        </button>
        <button type="button" className="btn btn--primary" onClick={() => setCreating(true)} disabled={!board}>
          New card
        </button>
      </header>
      <div className="banners">
        {loadError && <div className="notice notice--error">{loadError}</div>}
        {!loadError && board?.configError && (
          <div className="notice notice--error" role="alert">
            <strong>config.yaml has an error; the last good settings stay in use until it's fixed.</strong>
            <pre className="banner__detail">{board.configError}</pre>
          </div>
        )}
        {!loadError && board && board.skippedFiles.length > 0 && <SkippedFiles files={board.skippedFiles} />}
      </div>
      <div className="workspace">
        {showSettings ? (
          <SettingsPage notify={notify} onClose={() => openSettings(false)} onSaved={load} />
        ) : (
          <Board cards={list} selectedId={selected} onOpen={open} onMove={onMove} />
        )}
        {selected && !showSettings && (
          <Drawer
            id={selected}
            refreshKey={refreshKey}
            defaultGatePlan={board?.defaultGatePlan ?? true}
            repos={board?.repos ?? []}
            opencodeModels={board?.opencodeModels ?? []}
            onClose={() => open(null)}
            notify={notify}
          />
        )}
      </div>
      <NewCardDialog
        open={creating}
        repos={board?.repos ?? []}
        onClose={() => setCreating(false)}
        onCreated={(id) => {
          setCreating(false);
          open(id);
        }}
        notify={notify}
      />
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast--${t.tone}`} role={t.tone === "error" ? "alert" : "status"}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

function SkippedFiles({ files }: { files: SkippedFile[] }) {
  const n = files.length;
  return (
    <div className="notice notice--attention" role="status">
      <strong>
        {n === 1 ? "1 file in cards/ isn't" : `${n} files in cards/ aren't`} on the board.
      </strong>
      <ul className="banner__list">
        {files.map((f) => (
          <li key={f.name}>
            <code>{f.name}</code>: {f.reason}
          </li>
        ))}
      </ul>
    </div>
  );
}
