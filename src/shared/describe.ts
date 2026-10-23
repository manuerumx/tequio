/**
 * Readable lines from raw log records, shared by the CLI's live output and
 * the board's log tail. Works on plain JSON, so it has no SDK imports.
 */

export interface LogLine {
  ts?: string;
  kind: "stage" | "tool" | "text" | "result" | "warn" | "error";
  text: string;
}

export function shorten(s: string, n = 90): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

type Block = { type?: string; name?: string; text?: string; input?: Record<string, unknown> };

function toolLine(block: Block): string {
  if (block.name === "StructuredOutput") return "returning answer";
  const input = block.input ?? {};
  const arg = input.query ?? input.url ?? input.file_path ?? input.pattern ?? input.command ?? "";
  return `${block.name}${arg ? ` ${shorten(String(arg), 80)}` : ""}`;
}

/** Lines for one SDK message. `withText` adds the agent's own prose (the board shows it; the CLI doesn't). */
export function describeEvent(event: unknown, opts: { withText?: boolean } = {}): LogLine[] {
  const e = event as { type?: string; subtype?: string; parent_tool_use_id?: string | null; message?: { content?: unknown }; errors?: string[] };
  if (e?.type === "assistant" && !e.parent_tool_use_id && Array.isArray(e.message?.content)) {
    const lines: LogLine[] = [];
    for (const block of e.message.content as Block[]) {
      if (block.type === "tool_use") lines.push({ kind: "tool", text: toolLine(block) });
      else if (opts.withText && block.type === "text" && block.text?.trim()) lines.push({ kind: "text", text: shorten(block.text, 400) });
    }
    return lines;
  }
  if (e?.type === "result" && e.subtype && e.subtype !== "success") {
    return [{ kind: "error", text: `${e.subtype}${e.errors?.length ? `: ${shorten(e.errors.join("; "), 200)}` : ""}` }];
  }
  return [];
}

/** Lines for one record of logs/<stage>.jsonl (Tequio markers and wrapped SDK messages). */
export function describeLogRecord(record: unknown): LogLine[] {
  const r = record as {
    ts?: string;
    type?: string;
    stage?: string;
    attempt?: number;
    model?: string;
    resume?: unknown;
    outcome?: string;
    turns?: number;
    costUsd?: number;
    errors?: string[];
    msg?: unknown;
  };
  if (r?.type === "tequio_attempt") {
    const attempt = r.attempt && r.attempt > 1 ? ` (attempt ${r.attempt})` : "";
    return [{ ts: r.ts, kind: "stage", text: `${r.stage}${attempt}${r.resume ? " · resuming session" : ""} · ${r.model}` }];
  }
  if (r?.type === "tequio_result") {
    const turns = `${r.turns} ${r.turns === 1 ? "turn" : "turns"}`;
    const errors = r.errors?.length && r.outcome !== "completed" ? ` · ${shorten(r.errors.join("; "), 200)}` : "";
    const kind = r.outcome === "completed" ? "result" : r.outcome === "error" ? "error" : "warn";
    return [{ ts: r.ts, kind, text: `${r.outcome} · ${turns} · $${(r.costUsd ?? 0).toFixed(2)}${errors}` }];
  }
  if (r && "msg" in r) return describeEvent(r.msg, { withText: true }).map((l) => ({ ts: r.ts, ...l }));
  return [];
}
