import { useDraggable } from "@dnd-kit/core";
import type { CardView } from "../../../src/shared/api-types";
import { budgetUsed, needsYouLabel, repoName, usd } from "../format";

export function CardTile({ card, selected, onOpen }: { card: CardView; selected: boolean; onOpen: (id: string) => void }) {
  const draggable = card.status === "backlog" || card.status === "ready";
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: card.id,
    disabled: !draggable,
    data: { status: card.status },
  });
  const badge = needsYouLabel(card);
  const used = budgetUsed(card);
  const style = transform ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` } : undefined;

  return (
    <article
      ref={setNodeRef}
      style={style}
      className={`tile${selected ? " tile--selected" : ""}${isDragging ? " tile--dragging" : ""}${draggable ? " tile--draggable" : ""}`}
      data-testid={`tile-${card.id}`}
    >
      <button
        type="button"
        className="tile__open"
        onClick={() => onOpen(card.id)}
        aria-label={`Open card ${card.id}: ${card.title}`}
        {...(draggable ? listeners : {})}
        {...(draggable ? attributes : {})}
      >
        <span className="tile__meta">
          <span className="tile__id">{card.id}</span>
          <span className="chip">{card.type}</span>
          {card.stage && <span className="tile__stage">{card.stage}</span>}
          {card.running && <span className="running" title="Running now" aria-label="Running now" />}
        </span>
        <span className="tile__title">{card.title}</span>
        {card.repo && (
          <span className="tile__repo" title={card.branch ? `${card.repo} · ${card.branch}` : card.repo}>
            {repoName(card.repo)}
            {card.branch ? ` · ${card.branch}` : ""}
          </span>
        )}
        {badge && <span className="badge badge--attention">{badge}</span>}
        {card.status === "failed" && card.error && <span className="tile__error">{card.error}</span>}
        {card.waitingForBrowser && <span className="tile__note">Waiting for the browser</span>}
        {!card.taskWritten && (card.status === "backlog" || card.status === "ready") && <span className="tile__note tile__note--warn">Task not written yet</span>}
        <span className="tile__spend" title={`${card.turns}/${card.budget.maxTurns} turns`}>
          <span className="meter" aria-hidden="true">
            <span className={`meter__fill${used >= 1 ? " meter__fill--full" : ""}`} style={{ width: `${Math.round(used * 100)}%` }} />
          </span>
          <span>
            {usd(card.costUsd)} / {usd(card.budget.maxUsd)}
          </span>
        </span>
      </button>
    </article>
  );
}
