import type {
  ActionName,
  ActionResponse,
  BoardEvent,
  BoardResponse,
  CardDetail,
  CardView,
  CompareRun,
  DraftsPreview,
  LogLine,
  PrPreview,
  SettingsResponse,
  SettingsSection,
  Stage,
} from "../../src/shared/api-types";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: method === "GET" ? {} : { "content-type": "application/json", "x-tequio": "1" },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  if (res.status === 401) throw new ApiError("Signed out. Open the link printed by `tequio serve`.", 401);
  const type = res.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? res.statusText, res.status);
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  board: () => request<BoardResponse>("GET", "/api/board"),
  card: (id: string) => request<CardDetail>("GET", `/api/cards/${enc(id)}`),
  file: (id: string, name: string) => request<string>("GET", `/api/cards/${enc(id)}/files/${enc(name)}`),
  create: (input: { title: string; body: string; ready: boolean; type: CardView["type"]; repo?: string }) =>
    request<CardView>("POST", "/api/cards", input),
  saveBody: (id: string, body: string, baseHash: string) =>
    request<CardDetail>("PUT", `/api/cards/${enc(id)}/body`, { body, baseHash }),
  move: (id: string, to: "ready" | "backlog") => request<ActionResponse>("POST", `/api/cards/${enc(id)}/move`, { to }),
  action: (id: string, action: ActionName, text?: string) =>
    request<ActionResponse>("POST", `/api/cards/${enc(id)}/actions/${action}`, text === undefined ? {} : { text }),
  compares: (id: string) => request<CompareRun[]>("GET", `/api/cards/${enc(id)}/compare`),
  compareFile: (id: string, run: string, file: string) => request<string>("GET", `/api/cards/${enc(id)}/compare/${enc(run)}/${enc(file)}`),
  compare: (id: string, model?: string) => request<{ message: string; run: string }>("POST", `/api/cards/${enc(id)}/compare`, model ? { model } : {}),
  boardSettings: () => request<SettingsResponse>("GET", "/api/settings"),
  saveBoardSettings: (section: SettingsSection, version: string, values: unknown) =>
    request<{ message: string; settings: SettingsResponse }>("PUT", `/api/settings/${section}`, { version, values }),
  prPreview: (id: string) => request<PrPreview>("GET", `/api/cards/${enc(id)}/pr`),
  openPr: (id: string) => request<ActionResponse>("POST", `/api/cards/${enc(id)}/pr`),
  draftsPreview: (id: string) => request<DraftsPreview>("GET", `/api/cards/${enc(id)}/drafts`),
  addDrafts: (id: string) => request<ActionResponse>("POST", `/api/cards/${enc(id)}/drafts`),
  settings: (id: string, input: { gatePlan?: boolean | null; budget?: { maxTurns?: number; maxUsd?: number }; repo?: string; researchExecutor?: string; implementExecutor?: string }) =>
    request<ActionResponse>("PATCH", `/api/cards/${enc(id)}/settings`, input),
};

export type ConnectionState = "connecting" | "live" | "offline";

/** Board events over SSE. EventSource reconnects on its own; `onState` reports it. */
export function subscribeBoard(onEvent: (e: BoardEvent) => void, onState: (s: ConnectionState) => void): () => void {
  const source = new EventSource("/api/events");
  onState("connecting");
  source.addEventListener("ready", () => onState("live"));
  source.addEventListener("error", () => onState(source.readyState === EventSource.CLOSED ? "offline" : "connecting"));
  for (const type of ["card", "run", "config", "files"] as const) {
    source.addEventListener(type, (e) => onEvent(JSON.parse((e as MessageEvent).data) as BoardEvent));
  }
  return () => source.close();
}

/** A stage log, from its last lines onward. */
export function subscribeLog(id: string, stage: Stage, onLines: (lines: LogLine[]) => void): () => void {
  const source = new EventSource(`/api/cards/${enc(id)}/log?stage=${stage}`);
  source.addEventListener("lines", (e) => onLines(JSON.parse((e as MessageEvent).data) as LogLine[]));
  return () => source.close();
}
