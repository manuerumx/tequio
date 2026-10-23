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
import { useState } from "react";
import { STATUS_ORDER, type CardStatus, type CardView } from "../../../src/shared/api-types";
import { canDrop, COLUMN_LABELS } from "../format";
import { CardTile } from "./CardTile";

function Column(props: {
  status: CardStatus;
  cards: CardView[];
  dragFrom: CardStatus | null;
  selectedId: string | null;
  onOpen: (id: string) => void;
}) {
  const { status, cards, dragFrom } = props;
  const allowed = dragFrom !== null && canDrop(dragFrom, status);
  const { setNodeRef, isOver } = useDroppable({ id: status, disabled: !allowed });
  const attention = cards.filter((c) => c.needsYou).length;
  const cls = ["column", allowed ? "column--droppable" : "", allowed && isOver ? "column--over" : "", dragFrom && !allowed && dragFrom !== status ? "column--blocked" : ""];
  return (
    <section ref={setNodeRef} className={cls.filter(Boolean).join(" ")} aria-label={COLUMN_LABELS[status]} data-testid={`column-${status}`}>
      <header className="column__head">
        <h2>{COLUMN_LABELS[status]}</h2>
        <span className="column__count">{cards.length}</span>
        {attention > 0 && <span className="badge badge--attention">{attention} need you</span>}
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
      <main className="board">
        {STATUS_ORDER.map((status) => (
          <Column
            key={status}
            status={status}
            cards={byStatus.get(status) ?? []}
            dragFrom={dragFrom}
            selectedId={props.selectedId}
            onOpen={props.onOpen}
          />
        ))}
      </main>
    </DndContext>
  );
}
