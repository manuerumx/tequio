// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CardView } from "../../src/shared/api-types";
import { ActionPanel } from "../src/components/ActionPanel";
import { CardTile } from "../src/components/CardTile";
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
