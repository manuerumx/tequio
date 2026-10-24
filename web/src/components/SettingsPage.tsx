import { useEffect, useState, type ReactNode } from "react";
import type { SettingsResponse, SettingsSection, SettingsValues } from "../../../src/shared/api-types";
import { api } from "../api";
import type { Notify } from "./ActionPanel";
import { Notice } from "./bits";

const STAGES = ["research", "plan", "implement", "verify"] as const;
type Repo = SettingsValues["repos"][number];

/**
 * Board-wide settings, saved to config.yaml one section at a time. A save
 * changes only that section's keys, and is refused if the file changed since
 * this page read it.
 */
export function SettingsPage({ notify, onClose, onSaved }: { notify: Notify; onClose: () => void; onSaved: () => void }) {
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);

  const load = () => {
    setStale(false);
    api.boardSettings().then(
      (s) => {
        setSettings(s);
        setError(null);
      },
      (err: Error) => setError(err.message),
    );
  };
  useEffect(load, []);

  const save = async (section: SettingsSection, values: unknown): Promise<boolean> => {
    if (!settings) return false;
    try {
      const res = await api.saveBoardSettings(section, settings.version, values);
      setSettings(res.settings);
      notify(res.message, "ok");
      onSaved();
      return true;
    } catch (err) {
      const e = err as Error & { status?: number };
      if (e.status === 409) setStale(true);
      notify(e.message, "error");
      return false;
    }
  };

  return (
    <div className="board-settings" data-testid="settings">
      <div className="board-settings__head">
        <h2>Settings</h2>
        <span className="board-settings__path" title={settings?.path}>
          <bdi dir="ltr">{settings?.path ?? "config.yaml"}</bdi>
        </span>
        <button type="button" className="btn" onClick={onClose}>
          Back to the board
        </button>
      </div>
      {error && <Notice tone="error">{error} Fix config.yaml by hand, then reload.</Notice>}
      {stale && (
        <Notice tone="attention">
          config.yaml changed on disk, so nothing was saved.{" "}
          <button type="button" className="link" onClick={load}>
            Reload the current values
          </button>
        </Notice>
      )}
      {settings && (
        <div className="board-settings__sections" key={settings.version}>
          <General values={settings.values.general} save={(v) => save("general", v)} />
          <Stages values={settings.values.stages} claudeModels={settings.claudeModels} opencodeModels={settings.values.opencode.models} save={(v) => save("stages", v)} />
          <Repos values={settings.values.repos} save={(v) => save("repos", v)} />
          <OpenCode values={settings.values.opencode} save={(v) => save("opencode", v)} />
          <Browser values={settings.values.browser} save={(v) => save("browser", v)} />
          <Notes values={settings.values.notes} save={(v) => save("notes", v)} />
        </div>
      )}
    </div>
  );
}

/**
 * A section form: edits stay local until Save. `confirm` returns a question
 * when the change needs a second look (a new repo, pull requests on), and
 * Save then asks it before writing.
 */
function Section<T>(props: {
  title: string;
  hint: string;
  saved: T;
  save: (v: T) => Promise<boolean>;
  confirm?: (draft: T, saved: T) => string | null;
  children: (draft: T, set: (v: T) => void) => ReactNode;
}) {
  const [draft, setDraft] = useState<T>(props.saved);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(props.saved);
  const write = async () => {
    setAsking(null);
    setBusy(true);
    await props.save(draft);
    setBusy(false);
  };
  const onSave = () => {
    const question = props.confirm?.(draft, props.saved) ?? null;
    if (question) setAsking(question);
    else void write();
  };
  const id = `settings-${props.title.toLowerCase().replace(/\W+/g, "-")}`;
  return (
    <section className="board-settings__section" aria-labelledby={id}>
      <h3 id={id}>{props.title}</h3>
      <p className="board-settings__hint">{props.hint}</p>
      <div className="board-settings__fields">{props.children(draft, setDraft)}</div>
      <div className="panel__row">
        {asking ? (
          <span className="confirm" role="group" aria-label={asking}>
            <span>{asking}</span>
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void write()}>
              Yes, save
            </button>
            <button type="button" className="btn" onClick={() => setAsking(null)}>
              No
            </button>
          </span>
        ) : (
          <>
            <button type="button" className="btn btn--primary" disabled={!dirty || busy} onClick={onSave}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className="btn" disabled={!dirty || busy} onClick={() => setDraft(props.saved)}>
              Revert
            </button>
          </>
        )}
      </div>
    </section>
  );
}

function NumberField({ label, value, onChange, step = 1, min }: { label: string; value: number; onChange: (n: number) => void; step?: number; min?: number }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input type="number" value={Number.isFinite(value) ? value : ""} step={step} min={min} onChange={(e) => onChange(e.target.valueAsNumber)} />
    </label>
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function General({ values, save }: { values: SettingsValues["general"]; save: (v: SettingsValues["general"]) => Promise<boolean> }) {
  return (
    <Section
      title="Gates and budget"
      hint="Defaults for every card; a card's own budget or plan gate overrides them."
      saved={values}
      save={save}
      confirm={(d, s) => (s.planGate && !d.planGate ? "Turn the plan gate off? Cards will go from Plan straight to Implement unless they turn it on." : null)}
    >
      {(d, set) => (
        <>
          <Check label="Pause for plan approval" checked={d.planGate} onChange={(planGate) => set({ ...d, planGate })} />
          <NumberField label="Max turns per card" value={d.maxTurns} min={1} onChange={(maxTurns) => set({ ...d, maxTurns })} />
          <NumberField label="Max USD per card" value={d.maxUsd} step={0.5} min={0} onChange={(maxUsd) => set({ ...d, maxUsd })} />
          <NumberField label="Cards running at once" value={d.concurrency} min={1} onChange={(concurrency) => set({ ...d, concurrency })} />
          <NumberField label="Implement retries after a failed Verify" value={d.verifyRetries} min={0} onChange={(verifyRetries) => set({ ...d, verifyRetries })} />
        </>
      )}
    </Section>
  );
}

const OTHER = "__other__";

function Stages(props: {
  values: SettingsValues["stages"];
  claudeModels: string[];
  opencodeModels: string[];
  save: (v: SettingsValues["stages"]) => Promise<boolean>;
}) {
  return (
    <Section title="Stages" hint="Executor and model per stage; a card can override Research and Implement. Changes apply to the next stage started." saved={props.values} save={props.save}>
      {(d, set) =>
        STAGES.map((stage) => {
          const s = d[stage];
          const choices = s.executor === "opencode" ? props.opencodeModels : props.claudeModels;
          const known = choices.includes(s.model);
          const executors = ["claude", "opencode", ...(["claude", "opencode"].includes(s.executor) ? [] : [s.executor])];
          const put = (next: Partial<typeof s>) => set({ ...d, [stage]: { ...s, ...next } });
          return (
            <div className="board-settings__row" key={stage}>
              <span className="board-settings__label">{stage}</span>
              <select
                aria-label={`${stage} executor`}
                value={s.executor}
                onChange={(e) => {
                  const executor = e.target.value;
                  const list = executor === "opencode" ? props.opencodeModels : props.claudeModels;
                  put({ executor, model: list.includes(s.model) ? s.model : (list[0] ?? s.model) });
                }}
              >
                {executors.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
              <select aria-label={`${stage} model`} value={known ? s.model : OTHER} onChange={(e) => put({ model: e.target.value === OTHER ? "" : e.target.value })}>
                {choices.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
                {s.executor !== "opencode" && <option value={OTHER}>Other…</option>}
              </select>
              {!known && s.executor !== "opencode" && (
                <input aria-label={`${stage} model name`} placeholder="claude-…" value={s.model} onChange={(e) => put({ model: e.target.value })} />
              )}
            </div>
          );
        })
      }
    </Section>
  );
}

const emptyRepo: Repo = { path: "", setup: null, test: null, pr: null };

function Repos({ values, save }: { values: SettingsValues["repos"]; save: (v: SettingsValues["repos"]) => Promise<boolean> }) {
  return (
    <Section
      title="Repos"
      hint="The repos code and mixed cards may change (repos.allow). Setup runs in each new worktree; Verify must run the test command. Pull requests let Tequio push a card's branch and open a draft when you ask."
      saved={values}
      save={save}
      confirm={(d, s) => {
        const before = new Map(s.map((r) => [r.path, r]));
        // A new repo with pull requests on is named once, with what that allows.
        const added = d.filter((r) => !before.has(r.path)).map((r) => (r.pr ? `${r.path} (and push branches and open pull requests for it)` : r.path));
        const prOn = d.filter((r) => r.pr && before.has(r.path) && !before.get(r.path)!.pr).map((r) => r.path);
        const parts = [
          ...(added.length ? [`let agents change ${added.join(", ")}`] : []),
          ...(prOn.length ? [`let Tequio push branches and open pull requests for ${prOn.join(", ")}`] : []),
        ];
        return parts.length ? `Save and ${parts.join(", and ")}?` : null;
      }}
    >
      {(d, set) => {
        const put = (i: number, next: Partial<Repo>) => set(d.map((r, j) => (j === i ? { ...r, ...next } : r)));
        return (
          <>
            {d.length === 0 && <p className="board-settings__hint">No repos yet: code cards can't run until you add one.</p>}
            {d.map((r, i) => (
              <fieldset className="board-settings__repo" key={i}>
                <legend>{r.path || "New repo"}</legend>
                <label className="field">
                  <span>Path</span>
                  <input value={r.path} placeholder="~/Developer/app" onChange={(e) => put(i, { path: e.target.value })} />
                </label>
                <label className="field">
                  <span>Setup command</span>
                  <input value={r.setup ?? ""} placeholder="npm ci" onChange={(e) => put(i, { setup: e.target.value || null })} />
                </label>
                <label className="field">
                  <span>Test command</span>
                  <input value={r.test ?? ""} placeholder="npm test" onChange={(e) => put(i, { test: e.target.value || null })} />
                </label>
                <Check label="Allow draft pull requests" checked={!!r.pr} onChange={(on) => put(i, { pr: on ? { remote: null, base: null } : null })} />
                {r.pr && (
                  <>
                    <label className="field">
                      <span>Remote</span>
                      <input value={r.pr.remote ?? ""} placeholder="origin" onChange={(e) => put(i, { pr: { ...r.pr!, remote: e.target.value || null } })} />
                    </label>
                    <label className="field">
                      <span>Base branch</span>
                      <input value={r.pr.base ?? ""} placeholder="the repo's default branch" onChange={(e) => put(i, { pr: { ...r.pr!, base: e.target.value || null } })} />
                    </label>
                  </>
                )}
                <div className="panel__row">
                  <button type="button" className="btn btn--danger" onClick={() => set(d.filter((_, j) => j !== i))}>
                    Remove
                  </button>
                </div>
              </fieldset>
            ))}
            <div className="panel__row">
              <button type="button" className="btn" onClick={() => set([...d, emptyRepo])}>
                Add repo
              </button>
            </div>
          </>
        );
      }}
    </Section>
  );
}

function OpenCode({ values, save }: { values: SettingsValues["opencode"]; save: (v: SettingsValues["opencode"]) => Promise<boolean> }) {
  const [adding, setAdding] = useState("");
  return (
    <Section
      title="OpenCode models"
      hint="Free models OpenCode stages may use, as opencode/<model-id>. Check each model's data policy before adding it: some free models may use your prompts for training."
      saved={values}
      save={save}
      confirm={(d, s) => {
        const added = d.models.filter((m) => !s.models.includes(m));
        return added.length ? `Allow ${added.join(", ")}? Cards may send their task and files to it.` : null;
      }}
    >
      {(d, set) => (
        <>
          <ul className="board-settings__list">
            {d.models.map((m) => (
              <li key={m}>
                <code>{m}</code>
                <button type="button" className="btn btn--icon" aria-label={`Remove ${m}`} onClick={() => set({ models: d.models.filter((x) => x !== m) })}>
                  ×
                </button>
              </li>
            ))}
          </ul>
          <form
            className="board-settings__row"
            onSubmit={(e) => {
              e.preventDefault();
              const m = adding.trim();
              if (m && !d.models.includes(m)) set({ models: [...d.models, m] });
              setAdding("");
            }}
          >
            <input aria-label="New OpenCode model" placeholder="opencode/model-id" value={adding} onChange={(e) => setAdding(e.target.value)} />
            <button type="submit" className="btn" disabled={!adding.trim()}>
              Add
            </button>
          </form>
        </>
      )}
    </Section>
  );
}

function Browser({ values, save }: { values: SettingsValues["browser"]; save: (v: SettingsValues["browser"]) => Promise<boolean> }) {
  return (
    <Section title="Browser" hint="Browse and mixed cards use Tequio's own browser profile, one card at a time." saved={values} save={save}>
      {(d, set) => (
        <>
          <Check label="Hide the browser window (headless)" checked={d.headless} onChange={(headless) => set({ ...d, headless })} />
          <label className="field">
            <span>Browser</span>
            <select value={d.channel} onChange={(e) => set({ ...d, channel: e.target.value as typeof d.channel })}>
              <option value="chrome">Chrome</option>
              <option value="msedge">Edge</option>
            </select>
          </label>
        </>
      )}
    </Section>
  );
}

function Notes({ values, save }: { values: SettingsValues["notes"]; save: (v: SettingsValues["notes"]) => Promise<boolean> }) {
  return (
    <Section title="Notes" hint="The Obsidian vault finished research cards are published to (its Tequio/ folder). Leave it empty to skip publishing." saved={values} save={save}>
      {(d, set) => (
        <label className="field">
          <span>Vault folder</span>
          <input value={d.vault ?? ""} placeholder="~/Documents/Vault" onChange={(e) => set({ vault: e.target.value || null })} />
        </label>
      )}
    </Section>
  );
}
