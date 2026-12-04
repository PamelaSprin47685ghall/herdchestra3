import { useMemo, useState } from "react";
import {
  ArchiveIcon,
  CheckCircle2Icon,
  InboxIcon,
  OctagonXIcon,
  PauseIcon,
  PlayIcon,
  ShieldCheckIcon,
  SparklesIcon,
  WrenchIcon,
} from "lucide-react";
import { Badge } from "@herd/deer-flow-ui/ui/badge";
import { Button } from "@herd/deer-flow-ui/ui/button";
import { ScrollArea } from "@herd/deer-flow-ui/ui/scroll-area";
import type { KanbanBoardState, KanbanCard, KanbanLogEntry, KanbanTriageItem } from "../protocol/types";
import { KanbanCardDrawer, type SelectedKanbanItem } from "./KanbanCardDrawer";

const KIND_STYLES: Record<string, string> = {
  user: "border-sky-500/40 bg-sky-500/10 text-sky-600 dark:text-sky-300",
  side: "border-violet-500/40 bg-violet-500/10 text-violet-600 dark:text-violet-300",
  report: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300",
  blocker: "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300",
};

function TriageCardTile({
  item,
  onSelect,
}: {
  item: KanbanTriageItem;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="bg-card hover:border-primary/50 block w-full min-w-0 overflow-hidden rounded-xl border p-3 text-left shadow-xs transition-colors"
    >
      <div className="mb-1.5 flex items-center justify-between gap-1.5">
        <span className="text-muted-foreground font-mono text-[10px] font-medium">{item.id}</span>
        <span className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${KIND_STYLES[item.kind] ?? ""}`}>
          {item.kind}
        </span>
      </div>
      <div className="line-clamp-2 text-xs font-medium leading-snug">{item.title}</div>
      {item.summary !== item.title && (
        <p className="text-muted-foreground mt-1 line-clamp-2 text-[11px] leading-snug">{item.summary}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1">
        {item.fromCardId && (
          <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
            ← {item.fromCardId}
          </Badge>
        )}
        <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px]">
          {item.gen < 0 ? "user" : `g${item.gen}`}
        </Badge>
      </div>
    </button>
  );
}

function WorkCardTile({
  card,
  onSelect,
}: {
  card: KanbanCard;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="bg-card hover:border-primary/50 block w-full min-w-0 overflow-hidden rounded-xl border p-3 text-left shadow-xs transition-colors"
    >
      <div className="mb-1.5 flex items-center justify-between gap-1.5">
        <span className="text-muted-foreground font-mono text-[10px] font-medium">{card.id}</span>
        <div className="flex items-center gap-1">
          {card.revisions > 0 && (
            <Badge variant="outline" className="h-4 border-amber-500/40 px-1 font-mono text-[9px] text-amber-500">
              rev {card.revisions}
            </Badge>
          )}
          <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px]">
            g{card.gen}
          </Badge>
        </div>
      </div>
      <div className="line-clamp-2 text-xs font-medium leading-snug">{card.title}</div>
      {card.summary !== card.title && <p className="text-muted-foreground mt-1 line-clamp-2 text-[11px] leading-snug">{card.summary}</p>}
      {card.scope.length > 0 && (
        <div className="mt-1.5 flex min-w-0 flex-wrap gap-1 overflow-hidden">
          {card.scope.slice(0, 2).map((path) => (
            <span
              key={path}
              title={path}
              className="bg-muted text-muted-foreground block max-w-full truncate rounded px-1 py-0.5 font-mono text-[9px]"
            >
              {path}
            </span>
          ))}
          {card.scope.length > 2 && (
            <span className="text-muted-foreground font-mono text-[9px]">+{card.scope.length - 2}</span>
          )}
        </div>
      )}
      <div className="text-muted-foreground mt-2 flex items-center gap-2 font-mono text-[10px]">
        <span>G:{card.guards.length}</span>
        <span>C:{card.checks.length}</span>
        {!card.review && <span className="text-amber-500">L0</span>}
      </div>
    </button>
  );
}

export function KanbanBoard({
  board,
  logsByCard,
  onControl,
  onRequestLog,
}: {
  board: KanbanBoardState | null;
  logsByCard: Record<string, KanbanLogEntry[]>;
  onControl: (action: "pause" | "resume" | "stop" | "cancel", cardId?: string) => void;
  onRequestLog: (cardId: string) => void;
}) {
  const [selectedRef, setSelectedRef] = useState<{ kind: "card" | "triage"; id: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const columns = useMemo(() => {
    const cards = board?.cards ?? [];
    return {
      todo: cards.filter((c) => c.column === "todo"),
      inProgress: cards.filter((c) => c.column === "in-progress"),
      inReview: cards.filter((c) => c.column === "in-review"),
      done: cards.filter((c) => c.column === "done"),
      archived: cards.filter(
        (c) => c.column === "blocked" || c.column === "yielded" || c.column === "cancelled",
      ),
    };
  }, [board]);

  const selected: SelectedKanbanItem = useMemo(() => {
    if (!selectedRef || !board) return null;
    if (selectedRef.kind === "triage") {
      const triage = board.triage.find((t) => t.id === selectedRef.id);
      return triage ? { kind: "triage", triage } : null;
    }
    const card = board.cards.find((c) => c.id === selectedRef.id);
    return card ? { kind: "card", card } : null;
  }, [board, selectedRef]);

  if (!board) {
    return (
      <div className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm">
        <SparklesIcon className="size-8 opacity-40" />
        <p className="font-medium text-foreground">Herdchestra 3 Kanban Board</p>
        <p className="max-w-md text-xs">
          Waiting for a live board snapshot or <code className="bg-muted rounded px-1">.kanban/board.json</code>.
          Send a request to the Steward in Chat to populate Triage and dispatch vertical cards.
        </p>
      </div>
    );
  }

  const isPaused = board.enginePaused || board.globalPause;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="bg-muted/20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={board.globalPause ? "destructive" : board.enginePaused ? "outline" : "secondary"} className="text-[11px]">
            {board.globalPause ? "STOPPED" : board.enginePaused ? "SOFT-PAUSED" : board.active ? "ACTIVE" : "IDLE"}
          </Badge>
          <span className="text-muted-foreground font-mono text-[11px]">
            Slots {board.runningCount}{Number.isFinite(board.limits.maxConcurrent) ? `/${board.limits.maxConcurrent}` : ""} · Budget {board.turnCardsEmitted}{Number.isFinite(board.limits.maxCards) ? `/${board.limits.maxCards}` : ""}
          </span>
          {board.pauseReason && (
            <span className="text-xs text-amber-500" title={board.pauseReason}>
              {board.pauseReason}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {isPaused ? (
            <Button size="sm" variant="default" className="h-7 gap-1 px-2.5 text-xs" onClick={() => onControl("resume")}>
              <PlayIcon className="size-3.5" />
              Resume
            </Button>
          ) : (
            <Button size="sm" variant="outline" className="h-7 gap-1 px-2.5 text-xs" onClick={() => onControl("pause")}>
              <PauseIcon className="size-3.5" />
              Pause
            </Button>
          )}
          <Button
            size="sm"
            variant="destructive"
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() => onControl("stop")}
            disabled={board.globalPause}
          >
            <OctagonXIcon className="size-3.5" />
            Stop All
          </Button>
          {columns.archived.length > 0 && (
            <Button
              size="sm"
              variant={showArchived ? "secondary" : "ghost"}
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => setShowArchived((v) => !v)}
            >
              <ArchiveIcon className="size-3.5" />
              Archived ({columns.archived.length})
            </Button>
          )}
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-x-auto p-3 md:grid-cols-[repeat(5,minmax(12.5rem,1fr))]">
        {/* Column 1: Triage */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <InboxIcon className="size-3.5 text-violet-500" />
              Triage
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {board.triage.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {board.triage.map((item) => (
                <TriageCardTile
                  key={item.id}
                  item={item}
                  onSelect={() => setSelectedRef({ kind: "triage", id: item.id })}
                />
              ))}
              {board.triage.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">Empty</div>
              )}
            </div>
          </ScrollArea>
        </section>

        {/* Column 2: Todo */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="text-xs font-semibold">Todo</span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {columns.todo.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {columns.todo.map((card) => (
                <WorkCardTile
                  key={card.id}
                  card={card}
                  onSelect={() => setSelectedRef({ kind: "card", id: card.id })}
                />
              ))}
              {columns.todo.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">Empty</div>
              )}
            </div>
          </ScrollArea>
        </section>

        {/* Column 3: In Progress */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <WrenchIcon className="size-3.5 text-sky-500" />
              In Progress
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {columns.inProgress.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {columns.inProgress.map((card) => (
                <WorkCardTile
                  key={card.id}
                  card={card}
                  onSelect={() => setSelectedRef({ kind: "card", id: card.id })}
                />
              ))}
              {columns.inProgress.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">Idle</div>
              )}
            </div>
          </ScrollArea>
        </section>

        {/* Column 4: In Review */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <ShieldCheckIcon className="size-3.5 text-amber-500" />
              In Review
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {columns.inReview.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {columns.inReview.map((card) => (
                <WorkCardTile
                  key={card.id}
                  card={card}
                  onSelect={() => setSelectedRef({ kind: "card", id: card.id })}
                />
              ))}
              {columns.inReview.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">Idle</div>
              )}
            </div>
          </ScrollArea>
        </section>

        {/* Column 5: Done */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <CheckCircle2Icon className="size-3.5 text-emerald-500" />
              Done
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {columns.done.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {columns.done.map((card) => (
                <WorkCardTile
                  key={card.id}
                  card={card}
                  onSelect={() => setSelectedRef({ kind: "card", id: card.id })}
                />
              ))}
              {columns.done.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">None yet</div>
              )}
            </div>
          </ScrollArea>
        </section>
      </div>

      {showArchived && columns.archived.length > 0 && (
        <div className="bg-muted/20 shrink-0 border-t px-4 py-2">
          <div className="text-muted-foreground mb-1.5 text-[11px] font-semibold uppercase tracking-wide">
            Archived (Blocked / Yielded / Cancelled)
          </div>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {columns.archived.map((card) => (
              <button
                key={card.id}
                type="button"
                onClick={() => setSelectedRef({ kind: "card", id: card.id })}
                className="bg-card hover:border-primary/50 flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
              >
                <span className="font-mono text-[10px]">{card.id}</span>
                <Badge variant={card.column === "blocked" ? "destructive" : "outline"} className="h-4 px-1 text-[9px]">
                  {card.column}
                </Badge>
                <span className="max-w-[14rem] truncate">{card.title}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <KanbanCardDrawer
        selected={selected}
        logs={selected?.kind === "card" ? (logsByCard[selected.card.id] ?? []) : []}
        onClose={() => setSelectedRef(null)}
        onCancelCard={(cardId) => onControl("cancel", cardId)}
        onRefreshLog={onRequestLog}
      />
    </div>
  );
}
