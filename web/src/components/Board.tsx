import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useEffect, useRef, useState } from "react";
import { STATUS_ORDER, type CardStatus, type CardView } from "../../../src/shared/api-types";
import { canDrop, COLUMN_LABELS } from "../format";
import { CardTile } from "./CardTile";

/** Columns that can fold to a narrow strip; they need nothing from you, so they start folded. */
const FOLDABLE: CardStatus[] = ["done", "failed"];
const FOLDED_KEY = "tequio.folded";

function loadFolded(): CardStatus[] {
  try {
    const saved = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "null");
    return Array.isArray(saved) ? saved.filter((s) => FOLDABLE.includes(s)) : FOLDABLE;
  } catch {
    return FOLDABLE;
  }
}

function Column(props: {
  status: CardStatus;
  cards: CardView[];
  dragFrom: CardStatus | null;
  selectedId: string | null;
  folded: boolean;
  onFold?: () => void;
  onOpen: (id: string) => void;
}) {
  const { status, cards, dragFrom } = props;
  const label = COLUMN_LABELS[status];
  const allowed = dragFrom !== null && canDrop(dragFrom, status);
  const { setNodeRef, isOver } = useDroppable({ id: status, disabled: !allowed });
  const attention = cards.filter((c) => c.needsYou).length;
  const countCls = `column__count${status === "failed" && cards.length ? " column__count--failed" : ""}`;
  if (props.folded) {
    return (
      <section ref={setNodeRef} className="column column--folded" aria-label={label} data-testid={`column-${status}`}>
        <button type="button" className="column__unfold" aria-expanded={false} onClick={props.onFold} title={`Show ${label}`}>
          <span className={countCls}>{cards.length}</span>
          <span className="column__vlabel">{label}</span>
        </button>
      </section>
    );
  }
  const cls = ["column", allowed ? "column--droppable" : "", allowed && isOver ? "column--over" : "", dragFrom && !allowed && dragFrom !== status ? "column--blocked" : ""];
  return (
    <section ref={setNodeRef} className={cls.filter(Boolean).join(" ")} aria-label={label} data-testid={`column-${status}`}>
      <header className="column__head">
        <h2>{label}</h2>
        <span className={countCls}>{cards.length}</span>
        {attention > 0 && <span className="badge badge--attention">{attention} need you</span>}
        {props.onFold && (
          <button type="button" className="btn btn--icon column__fold" aria-expanded={true} aria-label={`Fold ${label}`} title={`Fold ${label}`} onClick={props.onFold}>
            ‹
          </button>
        )}
      </header>
      <div className="column__cards">
        {cards.map((card) => (
          <CardTile key={card.id} card={card} selected={card.id === props.selectedId} onOpen={props.onOpen} />
        ))}
        {cards.length === 0 && <p className="column__empty">{allowed ? "Drop here" : "No cards"}</p>}
      </div>
    </section>
  );
}

export function Board(props: {
  cards: CardView[];
  selectedId: string | null;
  onOpen: (id: string) => void;
  onMove: (id: string, to: "ready" | "backlog") => void;
}) {
  const [dragFrom, setDragFrom] = useState<CardStatus | null>(null);
  const [folded, setFolded] = useState<CardStatus[]>(loadFolded);
  const boardRef = useRef<HTMLElement>(null);
  const led = useRef(false);
  const toggleFold = (status: CardStatus) =>
    setFolded((prev) => {
      const next = prev.includes(status) ? prev.filter((s) => s !== status) : [...prev, status];
      try {
        localStorage.setItem(FOLDED_KEY, JSON.stringify(next));
      } catch {
        // Not saved; the board still works.
      }
      return next;
    });

  // The open card stays in view next to the drawer (which narrows the board).
  useEffect(() => {
    if (!props.selectedId) return;
    const frame = requestAnimationFrame(() =>
      boardRef.current?.querySelector(`[data-testid="tile-${props.selectedId}"]`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [props.selectedId]);

  // On first load, bring the first column with a card that needs you into view (on a phone, one column shows at a time).
  const firstNeedsYou = STATUS_ORDER.find((s) => props.cards.some((c) => c.status === s && c.needsYou));
  useEffect(() => {
    if (led.current || props.cards.length === 0) return;
    led.current = true;
    if (firstNeedsYou && !props.selectedId) boardRef.current?.querySelector(`[data-testid="column-${firstNeedsYou}"]`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [props.cards.length, firstNeedsYou, props.selectedId]);

  const sensors = useSensors(
    // A small distance lets a click open the card instead of starting a drag.
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );
  const byStatus = new Map<CardStatus, CardView[]>(STATUS_ORDER.map((s) => [s, []]));
  for (const card of props.cards) byStatus.get(card.status)?.push(card);
  for (const list of byStatus.values()) list.sort((a, b) => a.id.localeCompare(b.id));

  const onDragStart = (e: DragStartEvent) => setDragFrom((e.active.data.current?.status as CardStatus) ?? null);
  const onDragEnd = (e: DragEndEvent) => {
    const from = e.active.data.current?.status as CardStatus | undefined;
    const to = e.over?.id as CardStatus | undefined;
    setDragFrom(null);
    if (from && to && canDrop(from, to)) props.onMove(String(e.active.id), to as "ready" | "backlog");
  };

  return (
    <DndContext
      sensors={sensors}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={() => setDragFrom(null)}
      accessibility={{
        screenReaderInstructions: {
          draggable: "Press space to pick up the card, arrow keys to move it between Backlog and Ready, space to drop, escape to cancel.",
        },
      }}
    >
      <main className="board" ref={boardRef}>
        {STATUS_ORDER.map((status) => (
          <Column
            key={status}
            status={status}
            cards={byStatus.get(status) ?? []}
            dragFrom={dragFrom}
            selectedId={props.selectedId}
            folded={folded.includes(status)}
            onFold={FOLDABLE.includes(status) ? () => toggleFold(status) : undefined}
            onOpen={props.onOpen}
          />
        ))}
      </main>
    </DndContext>
  );
}
