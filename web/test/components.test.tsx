// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CardView } from "../../src/shared/api-types";
import { ActionPanel } from "../src/components/ActionPanel";
import { CardTile } from "../src/components/CardTile";
import { CompareTab } from "../src/components/CompareTab";
import { NewCardDialog } from "../src/components/NewCardDialog";
import { canDrop, needsYouLabel } from "../src/format";

function card(over: Partial<CardView> = {}): CardView {
  return {
    id: "0007",
    title: "Compare vector databases",
    type: "research",
    status: "ready",
    stage: null,
    waitingFor: null,
    question: null,
    error: null,
    costUsd: 1.2,
    turns: 10,
    budget: { maxTurns: 60, maxUsd: 5 },
    gatePlan: null,
    gatePlanEffective: true,
    running: false,
    needsYou: false,
    hint: null,
    repo: null,
    branch: null,
    answerKind: null,
    canAllowOnce: false,
    leftForYou: [],
    waitingForBrowser: null,
    researchExecutor: "claude",
    implementExecutor: "claude",
    updatedAt: "2026-10-23T12:00:00Z",
    ...over,
  };
}

function mockFetch(response: unknown = { message: "Done.", card: card() }) {
  const fn = vi.fn(async () => new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const buttons = () => screen.queryAllByRole("button").map((b) => b.textContent?.trim());

describe("ActionPanel", () => {
  it.each([
    [{ status: "waiting", waitingFor: "plan_approval" }, ["Approve plan", "Revise plan"]],
    [{ status: "waiting", waitingFor: "answer", question: "Which region?" }, ["Send answer"]],
    [{ status: "waiting", waitingFor: "budget", question: "Budget reached." }, ["Raise budget and resume"]],
    [{ status: "waiting", waitingFor: "verify", question: "Verify still fails." }, ["Send back", "Accept as is → Review"]],
    [{ status: "review" }, ["Approve → Done", "Send back"]],
    [{ status: "in_progress", running: true, stage: "plan" }, ["Cancel run"]],
    [{ status: "failed", error: "plan failed: overloaded", stage: "plan" }, ["Retry plan", "Reset"]],
    [{ status: "backlog" }, ["Move to Ready"]],
    [{ status: "ready" }, ["Back to Backlog"]],
    [{ status: "done" }, []],
  ] as [Partial<CardView>, string[]][])("for %j shows %j", (over, expected) => {
    render(<ActionPanel card={card(over)} notify={() => {}} />);
    expect(buttons()).toEqual(expected);
  });

  it("approves through the API with the write header", async () => {
    const fetch = mockFetch({ message: "Plan approved.", card: card() });
    const notify = vi.fn();
    render(<ActionPanel card={card({ status: "waiting", waitingFor: "plan_approval" })} notify={notify} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve plan" }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("Plan approved.", "ok"));
    expect(fetch).toHaveBeenCalledWith("/api/cards/0007/actions/approve", expect.objectContaining({
      method: "POST",
      headers: { "content-type": "application/json", "x-tequio": "1" },
      body: "{}",
    }));
  });

  it("sends an answer only once there is text, and shows the question as Markdown", async () => {
    const fetch = mockFetch();
    render(<ActionPanel card={card({ status: "waiting", waitingFor: "answer", question: "Self-hosted **only**?" })} notify={() => {}} />);
    expect(screen.getByText("only").tagName).toBe("STRONG");
    const send = screen.getByRole("button", { name: "Send answer" });
    expect(send).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "Yes, self-hosted." } });
    fireEvent.click(send);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(fetch.mock.calls[0]).toEqual(["/api/cards/0007/actions/answer", expect.objectContaining({ body: '{"text":"Yes, self-hosted."}' })]);
  });

  it("says when Tequio stopped the agent, and offers to cancel instead of answering", () => {
    render(
      <ActionPanel
        card={card({ status: "waiting", waitingFor: "answer", answerKind: "blocked", question: "Stopped before an outward action: `git push`." })}
        notify={() => {}}
      />,
    );
    expect(screen.getByText("Tequio stopped the agent:")).toBeTruthy();
    expect(buttons()).toEqual(["Send answer", "Cancel run"]);
  });

  it("offers Allow once only for a stopped browser action", async () => {
    const fetch = mockFetch();
    render(
      <ActionPanel
        card={card({ status: "waiting", waitingFor: "answer", answerKind: "blocked", canAllowOnce: true, question: "Stopped before an outward action in the browser." })}
        notify={() => {}}
      />,
    );
    expect(buttons()).toEqual(["Send answer", "Allow once", "Cancel run"]);
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/cards/0007/actions/allow", expect.anything()));
  });

  it("offers Retry or Run on Claude when OpenCode failed", async () => {
    const fetch = mockFetch();
    render(<ActionPanel card={card({ status: "waiting", waitingFor: "executor", question: "OpenCode couldn't finish research." })} notify={() => {}} />);
    expect(buttons()).toEqual(["Retry with OpenCode", "Run on Claude"]);
    fireEvent.click(screen.getByRole("button", { name: "Run on Claude" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/cards/0007/actions/use-claude", expect.anything()));
  });

  it("says when a card is waiting for the browser", () => {
    render(<ActionPanel card={card({ status: "in_progress", waitingForBrowser: "card 0003" })} notify={() => {}} />);
    expect(screen.getByText(/Waiting for the browser: card 0003 has it/)).toBeTruthy();
  });

  it("tells a code card's reviewer about the branch", () => {
    render(<ActionPanel card={card({ type: "code", status: "review", branch: "tequio/0007-x" })} notify={() => {}} />);
    expect(screen.getByText(/Approving removes the worktree and keeps tequio\/0007-x for you to merge/)).toBeTruthy();
  });

  it("asks before cancelling", async () => {
    const fetch = mockFetch();
    render(<ActionPanel card={card({ status: "in_progress", running: true })} notify={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel run" }));
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/cards/0007/actions/cancel", expect.anything()));
  });

  it("reports API errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Card 0007 is already running" }), { status: 409, headers: { "content-type": "application/json" } })));
    const notify = vi.fn();
    render(<ActionPanel card={card({ status: "review" })} notify={notify} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve → Done" }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("Card 0007 is already running", "error"));
  });

  it("lists what Verify left for you at Review and at Waiting (verify)", () => {
    const leftForYou = [{ criterion: "The branch is pushed to origin", action: "push", todo: "git push origin tequio/0007-x" }];
    const { unmount } = render(<ActionPanel card={card({ status: "review", leftForYou })} notify={() => {}} />);
    expect(screen.getByTestId("left-for-you").textContent).toContain("The branch is pushed to origin: git push origin tequio/0007-x");
    unmount();
    render(<ActionPanel card={card({ status: "waiting", waitingFor: "verify", question: "Verify still fails.", leftForYou })} notify={() => {}} />);
    expect(screen.getByTestId("left-for-you")).toBeTruthy();
  });

  it("shows no list when nothing is left for you", () => {
    render(<ActionPanel card={card({ status: "review" })} notify={() => {}} />);
    expect(screen.queryByTestId("left-for-you")).toBeNull();
  });
});

describe("CardTile", () => {
  const tile = (over: Partial<CardView>) =>
    render(
      <DndContext>
        <CardTile card={card(over)} selected={false} onOpen={() => {}} />
      </DndContext>,
    );

  it("shows what the card needs, its spend and running state", () => {
    tile({ status: "waiting", waitingFor: "answer", needsYou: true, running: false, stage: "plan" });
    expect(screen.getByText("Answer question")).toBeTruthy();
    expect(screen.getByText("$1.20 / $5.00")).toBeTruthy();
    expect(screen.getByText("plan")).toBeTruthy();
    cleanup();
    tile({ status: "in_progress", running: true });
    expect(screen.getByLabelText("Running now")).toBeTruthy();
    cleanup();
    tile({ status: "failed", error: "plan failed: overloaded" });
    expect(screen.getByText("plan failed: overloaded")).toBeTruthy();
  });

  it("shows a code card's repo and branch", () => {
    tile({ type: "code", repo: "~/Developer/notes-cli", branch: "tequio/0007-fix-it" });
    expect(screen.getByText("notes-cli · tequio/0007-fix-it")).toBeTruthy();
  });

  it("opens the card on click", () => {
    const onOpen = vi.fn();
    render(
      <DndContext>
        <CardTile card={card()} selected={false} onOpen={onOpen} />
      </DndContext>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Open card 0007/ }));
    expect(onOpen).toHaveBeenCalledWith("0007");
  });
});

describe("CompareTab", () => {
  it("shows the latest compare: summary first, then both outputs side by side", async () => {
    const responses: Record<string, unknown> = {
      "/api/cards/0007/compare": [{ name: "20261023-123456", running: false, files: ["compare.md", "research.claude.md", "research.opencode.md"] }],
      "/api/cards/0007/compare/20261023-123456/compare.md": "# Compare · 0007",
      "/api/cards/0007/compare/20261023-123456/research.claude.md": "Claude found **four** options.",
      "/api/cards/0007/compare/20261023-123456/research.opencode.md": "OpenCode found three.",
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const body = responses[url];
      return typeof body === "string"
        ? new Response(body, { status: 200, headers: { "content-type": "text/markdown" } })
        : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const detail = { ...card(), body: "", bodyHash: "", path: "", files: [], logs: [], attempts: { implement: 0, verifyRetries: 0, maxVerifyRetries: 2 }, code: null };
    render(<CompareTab detail={detail} models={["opencode/glm-5.3-flash-free"]} notify={() => {}} refreshKey={0} />);
    await waitFor(() => expect(screen.getByText("four").tagName).toBe("STRONG"));
    expect(screen.getByText("OpenCode found three.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Compare · 0007" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run compare" })).toHaveProperty("disabled", false);
  });
});

describe("NewCardDialog", () => {
  // jsdom has <dialog> but not showModal().
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  const repos = [{ label: "~/Developer/notes-cli", path: "/Users/me/Developer/notes-cli", test: "npm test" }];

  it("creates a code card in the chosen repo", async () => {
    const fetch = mockFetch(card({ id: "0008", type: "code" }));
    const onCreated = vi.fn();
    render(<NewCardDialog open repos={repos} onClose={() => {}} onCreated={onCreated} notify={() => {}} />);
    fireEvent.click(screen.getByLabelText("Code"));
    expect((screen.getByLabelText(/Repo/) as HTMLSelectElement).value).toBe("~/Developer/notes-cli");
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Add CSV export" } });
    fireEvent.click(screen.getByRole("button", { name: "Create card" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("0008"));
    const body = JSON.parse((fetch.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body).toMatchObject({ title: "Add CSV export", type: "code", repo: "~/Developer/notes-cli", ready: false });
  });

  it("can't create a code card when no repo is allowed", () => {
    render(<NewCardDialog open repos={[]} onClose={() => {}} onCreated={() => {}} notify={() => {}} />);
    fireEvent.click(screen.getByLabelText("Code"));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Fix it" } });
    expect(screen.getByText(/No repos are allowed yet/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create card" })).toHaveProperty("disabled", true);
  });
});

describe("format", () => {
  it("allows only Backlog ⇄ Ready drags", () => {
    expect(canDrop("backlog", "ready")).toBe(true);
    expect(canDrop("ready", "backlog")).toBe(true);
    expect(canDrop("ready", "in_progress")).toBe(false);
    expect(canDrop("review", "done")).toBe(false);
    expect(canDrop("backlog", "backlog")).toBe(false);
  });

  it("labels what a card needs", () => {
    expect(needsYouLabel(card({ status: "review" }))).toBe("Review");
    expect(needsYouLabel(card({ status: "waiting", waitingFor: "budget" }))).toBe("Budget reached");
    expect(needsYouLabel(card({ status: "in_progress" }))).toBeNull();
  });
});
