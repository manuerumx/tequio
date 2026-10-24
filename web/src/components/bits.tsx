import { useEffect, useState, type ReactNode } from "react";
import { api } from "../api";
import { renderMarkdown } from "../markdown";

/** A run file's text, fetched again whenever refreshKey changes. */
export function useFile(cardId: string, name: string | null, refreshKey: number): { text: string | null; error: string | null } {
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

/** `cardId`: show that card's browser screenshots (browser/<file>.png) in the text. */
export function Markdown({ text, className = "", cardId }: { text: string; className?: string; cardId?: string }) {
  // Sanitized in renderMarkdown; agent output is untrusted.
  return <div className={`markdown ${className}`} dangerouslySetInnerHTML={{ __html: renderMarkdown(text, { cardId }) }} />;
}

/** A button that asks once more before doing something hard to undo. */
export function ConfirmButton(props: {
  label: string;
  confirm: string;
  onConfirm: () => void;
  busy?: boolean;
  variant?: "danger" | "plain";
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" className={`btn btn--${props.variant ?? "plain"}`} disabled={props.busy} onClick={() => setAsking(true)}>
        {props.label}
      </button>
    );
  }
  return (
    <span className="confirm" role="group" aria-label={props.confirm}>
      <span>{props.confirm}</span>
      <button
        type="button"
        className="btn btn--danger"
        disabled={props.busy}
        onClick={() => {
          setAsking(false);
          props.onConfirm();
        }}
      >
        Yes
      </button>
      <button type="button" className="btn" onClick={() => setAsking(false)}>
        No
      </button>
    </span>
  );
}

/** A labelled text box with a submit button that stays disabled until there is text. */
export function TextAction(props: {
  label: string;
  placeholder: string;
  button: string;
  busy?: boolean;
  primary?: boolean;
  onSubmit: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const id = `ta-${props.button.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <form
      className="text-action"
      onSubmit={(e) => {
        e.preventDefault();
        void props.onSubmit(text.trim()).then((ok) => ok && setText(""));
      }}
    >
      <label htmlFor={id}>{props.label}</label>
      <textarea id={id} rows={3} value={text} placeholder={props.placeholder} onChange={(e) => setText(e.target.value)} />
      <button type="submit" className={`btn${props.primary ? " btn--primary" : ""}`} disabled={props.busy || !text.trim()}>
        {props.button}
      </button>
    </form>
  );
}

export function Notice({ tone, children }: { tone: "attention" | "error" | "info" | "ok"; children: ReactNode }) {
  return <div className={`notice notice--${tone}`}>{children}</div>;
}
