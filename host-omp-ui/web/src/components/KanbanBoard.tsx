import { useMemo, useState } from "react";
import {
  ArchiveIcon,
  CheckCircle2Icon,
  FileTextIcon,
  GitBranchIcon,
  LightbulbIcon,
  OctagonXIcon,
  PauseIcon,
  PlayIcon,
  SparklesIcon,
  WrenchIcon,
} from "lucide-react";
import { Badge } from "@herd/deer-flow-ui/ui/badge";
import { Button } from "@herd/deer-flow-ui/ui/button";
import { ScrollArea } from "@herd/deer-flow-ui/ui/scroll-area";
import type {
  KanbanAssumptionItem,
  KanbanBoardState,
  KanbanFactItem,
  KanbanLogEntry,
  KanbanTodoNode,
  KanbanWorkerSlot,
} from "../protocol/types";
import { KanbanCardDrawer, type SelectedKanbanItem } from "./KanbanCardDrawer";

const FACT_STYLES: Record<string, string> = {
  open: "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300",
  covered: "border-sky-500/40 bg-sky-500/10 text-sky-600 dark:text-sky-300",
  done: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300",
};

const ASSUMPTION_STYLES: Record<string, string> = {
  side: "border-violet-500/40 bg-violet-500/10 text-violet-600 dark:text-violet-300",
  complete: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300",
  pause: "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300",
  drop: "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300",
  abnormal: "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300",
  blocker: "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300",
};

function FactTile({ item, onSelect }: { item: KanbanFactItem; onSelect: () => void }) {
  const pct = Math.round((item.coverageRatio ?? 0) * 100);
  return (
    <button
      type="button"
      onClick={onSelect}
      className="bg-card hover:border-primary/50 block w-full min-w-0 overflow-hidden rounded-xl border p-3 text-left shadow-xs transition-colors"
    >
      <div className="mb-1.5 flex items-center justify-between gap-1.5">
        <span className="text-muted-foreground font-mono text-[10px] font-medium">{item.id}</span>
        <span className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${FACT_STYLES[item.status] ?? ""}`}>
          {item.status} · {pct}%
        </span>
      </div>
      <div className="line-clamp-3 whitespace-pre-wrap text-xs leading-snug">{item.value}</div>
      {item.coveringTodoIds.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {item.coveringTodoIds.slice(0, 4).map((tid) => (
            <Badge key={tid} variant="outline" className="h-4 px-1 font-mono text-[9px]">
              → {tid}
            </Badge>
          ))}
        </div>
      )}
    </button>
  );
}

function TodoTile({ node, onSelect }: { node: KanbanTodoNode; onSelect: () => void }) {
  const keyPreview = Array.isArray(node.key) ? node.key.join(", ") : node.key;
  return (
    <button
      type="button"
      onClick={onSelect}
      className="bg-card hover:border-primary/50 block w-full min-w-0 overflow-hidden rounded-xl border p-3 text-left shadow-xs transition-colors"
    >
      <div className="mb-1.5 flex items-center justify-between gap-1.5">
        <span className="text-muted-foreground font-mono text-[10px] font-medium">{node.id}</span>
        <div className="flex items-center gap-1">
          {node.ready && (
            <Badge variant="secondary" className="h-4 border-emerald-500/40 px-1 font-mono text-[9px] text-emerald-600 dark:text-emerald-300">
              ready
            </Badge>
          )}
          {node.inWorkerId && (
            <Badge variant="outline" className="h-4 border-sky-500/40 px-1 font-mono text-[9px] text-sky-500">
              {node.inWorkerId}
            </Badge>
          )}
          <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
            {node.kind}
          </Badge>
        </div>
      </div>
      <p className="text-muted-foreground line-clamp-1 font-mono text-[10px]" title={keyPreview}>
        key: {keyPreview}
      </p>
      <div className="mt-1 line-clamp-2 text-xs font-medium leading-snug">{node.value}</div>
      {node.depend.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {node.depend.map((dep) => (
            <Badge key={dep} variant="outline" className="h-4 border-amber-500/40 px-1 font-mono text-[9px] text-amber-500">
              wait:{dep}
            </Badge>
          ))}
        </div>
      )}
    </button>
  );
}

function WorkerTile({ worker, onSelect }: { worker: KanbanWorkerSlot; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="bg-card hover:border-primary/50 block w-full min-w-0 overflow-hidden rounded-xl border p-3 text-left shadow-xs transition-colors"
    >
      <div className="mb-1.5 flex items-center justify-between gap-1.5">
        <span className="text-muted-foreground font-mono text-[10px] font-medium">{worker.id}</span>
        <Badge variant={worker.status === "running" ? "default" : "secondary"} className="h-4 px-1.5 font-mono text-[9px]">
          {worker.status}
        </Badge>
      </div>
      <div className="flex flex-wrap gap-1">
        {worker.todos.map((tid) => (
          <Badge key={tid} variant="outline" className="h-4 px-1 font-mono text-[9px]">
            {tid}
          </Badge>
        ))}
      </div>
      {worker.model && (
        <div className="text-muted-foreground mt-1.5 truncate font-mono text-[10px]">{worker.model}</div>
      )}
    </button>
  );
}

function AssumptionTile({ item, onSelect }: { item: KanbanAssumptionItem; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="bg-card hover:border-primary/50 block w-full min-w-0 overflow-hidden rounded-xl border p-3 text-left shadow-xs transition-colors"
    >
      <div className="mb-1.5 flex items-center justify-between gap-1.5">
        <span className="text-muted-foreground font-mono text-[10px] font-medium">{item.id}</span>
        <span className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${ASSUMPTION_STYLES[item.kind] ?? ""}`}>
          {item.kind}{item.ack ? " · ack" : ""}
        </span>
      </div>
      <div className="line-clamp-2 whitespace-pre-wrap text-xs leading-snug">{item.value}</div>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        {item.fromWorkerId && (
          <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
            ← {item.fromWorkerId}
          </Badge>
        )}
        {item.key.slice(0, 3).map((ref) => (
          <Badge key={ref} variant="secondary" className="h-4 px-1 font-mono text-[9px]">
            {ref}
          </Badge>
        ))}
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
  const [selectedRef, setSelectedRef] = useState<{ kind: "fact" | "todo" | "assumption" | "worker"; id: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const grouped = useMemo(() => {
    const todos = board?.todos ?? [];
    const workers = board?.workers ?? [];
    const assumptions = board?.assumptions ?? [];
    return {
      pendingTodos: todos.filter((t) => t.status === "pending"),
      doneTodos: todos.filter((t) => t.status === "done"),
      blockedTodos: todos.filter((t) => t.status === "blocked"),
      activeWorkers: workers.filter((w) => w.status === "running" || w.status === "queued"),
      pastWorkers: workers.filter((w) => w.status !== "running" && w.status !== "queued"),
      openAssumptions: assumptions.filter((a) => !a.ack),
      ackedAssumptions: assumptions.filter((a) => a.ack),
    };
  }, [board]);

  const selected: SelectedKanbanItem = useMemo(() => {
    if (!selectedRef || !board) return null;
    if (selectedRef.kind === "fact") {
      const fact = board.facts.find((f) => f.id === selectedRef.id);
      return fact ? { kind: "fact", fact } : null;
    }
    if (selectedRef.kind === "todo") {
      const todo = board.todos.find((t) => t.id === selectedRef.id);
      return todo ? { kind: "todo", todo } : null;
    }
    if (selectedRef.kind === "assumption") {
      const assumption = board.assumptions.find((a) => a.id === selectedRef.id);
      return assumption ? { kind: "assumption", assumption } : null;
    }
    const worker = board.workers.find((w) => w.id === selectedRef.id);
    return worker ? { kind: "worker", worker } : null;
  }, [board, selectedRef]);

  if (!board) {
    return (
      <div className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm">
        <SparklesIcon className="size-8 opacity-40" />
        <p className="font-medium text-foreground">Herdchestra 3 `todo://` Whiteboard</p>
        <p className="max-w-md text-xs">
          Waiting for a live session snapshot. Every user message becomes a ground-truth Fact (<code className="bg-muted rounded px-1">F-xxx</code>) decomposed into Dual-DAG Todos (<code className="bg-muted rounded px-1">T-xxx</code>).
        </p>
      </div>
    );
  }

  const isPaused = board.enginePaused || board.globalPause;
  const archivedCount = grouped.blockedTodos.length + grouped.pastWorkers.length + grouped.ackedAssumptions.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="bg-muted/20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={board.globalPause ? "destructive" : board.enginePaused ? "outline" : "secondary"} className="text-[11px]">
            {board.globalPause ? "STOPPED" : board.enginePaused ? "SOFT-PAUSED" : board.active ? "ACTIVE" : "IDLE"}
          </Badge>
          <span className="text-muted-foreground font-mono text-[11px]">
            Workers {board.runningCount}{Number.isFinite(board.limits.maxConcurrent) ? `/${board.limits.maxConcurrent}` : ""} · Ready {board.readyFrontier.length} · Todos {board.counts.todosDone}/{board.counts.todos}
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
          {archivedCount > 0 && (
            <Button
              size="sm"
              variant={showArchived ? "secondary" : "ghost"}
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => setShowArchived((v) => !v)}
            >
              <ArchiveIcon className="size-3.5" />
              History ({archivedCount})
            </Button>
          )}
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-x-auto p-3 md:grid-cols-[repeat(5,minmax(12.5rem,1fr))]">
        {/* Column 1: Facts (F-xxx) */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <FileTextIcon className="size-3.5 text-sky-500" />
              Facts (F)
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {board.facts.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {board.facts.map((fact) => (
                <FactTile
                  key={fact.id}
                  item={fact}
                  onSelect={() => setSelectedRef({ kind: "fact", id: fact.id })}
                />
              ))}
              {board.facts.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">No user Facts yet</div>
              )}
            </div>
          </ScrollArea>
        </section>

        {/* Column 2: Todos (T-xxx Pending / Ready) */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <GitBranchIcon className="size-3.5 text-emerald-500" />
              Todos (T)
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {grouped.pendingTodos.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {grouped.pendingTodos.map((node) => (
                <TodoTile
                  key={node.id}
                  node={node}
                  onSelect={() => setSelectedRef({ kind: "todo", id: node.id })}
                />
              ))}
              {grouped.pendingTodos.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">Empty</div>
              )}
            </div>
          </ScrollArea>
        </section>

        {/* Column 3: Active Workers (W-xxx) */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <WrenchIcon className="size-3.5 text-indigo-500" />
              Workers (W)
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {grouped.activeWorkers.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {grouped.activeWorkers.map((worker) => (
                <WorkerTile
                  key={worker.id}
                  worker={worker}
                  onSelect={() => setSelectedRef({ kind: "worker", id: worker.id })}
                />
              ))}
              {grouped.activeWorkers.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">Idle</div>
              )}
            </div>
          </ScrollArea>
        </section>

        {/* Column 4: Open Assumptions (A-xxx) */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <LightbulbIcon className="size-3.5 text-violet-500" />
              Assumptions (A)
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {grouped.openAssumptions.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {grouped.openAssumptions.map((item) => (
                <AssumptionTile
                  key={item.id}
                  item={item}
                  onSelect={() => setSelectedRef({ kind: "assumption", id: item.id })}
                />
              ))}
              {grouped.openAssumptions.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">None open</div>
              )}
            </div>
          </ScrollArea>
        </section>

        {/* Column 5: Done Todos */}
        <section className="bg-muted/25 flex min-h-0 flex-col rounded-xl border">
          <header className="flex items-center justify-between border-b px-3 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <CheckCircle2Icon className="size-3.5 text-emerald-500" />
              Done (T)
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {grouped.doneTodos.length}
            </Badge>
          </header>
          <ScrollArea className="min-h-0 flex-1 p-2 [&>div>div]:!block">
            <div className="space-y-2">
              {grouped.doneTodos.map((node) => (
                <TodoTile
                  key={node.id}
                  node={node}
                  onSelect={() => setSelectedRef({ kind: "todo", id: node.id })}
                />
              ))}
              {grouped.doneTodos.length === 0 && (
                <div className="text-muted-foreground py-6 text-center text-[11px]">None yet</div>
              )}
            </div>
          </ScrollArea>
        </section>
      </div>

      {showArchived && archivedCount > 0 && (
        <div className="bg-muted/20 shrink-0 border-t px-4 py-2">
          <div className="text-muted-foreground mb-1.5 text-[11px] font-semibold uppercase tracking-wide">
            History (Blocked Todos / Finished Workers / Acked Assumptions)
          </div>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {grouped.blockedTodos.map((node) => (
              <button
                key={node.id}
                type="button"
                onClick={() => setSelectedRef({ kind: "todo", id: node.id })}
                className="bg-card hover:border-primary/50 flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
              >
                <span className="font-mono text-[10px]">{node.id}</span>
                <Badge variant="destructive" className="h-4 px-1 text-[9px]">blocked</Badge>
                <span className="max-w-[14rem] truncate">{node.value}</span>
              </button>
            ))}
            {grouped.pastWorkers.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={() => setSelectedRef({ kind: "worker", id: w.id })}
                className="bg-card hover:border-primary/50 flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
              >
                <span className="font-mono text-[10px]">{w.id}</span>
                <Badge variant="outline" className="h-4 px-1 text-[9px]">{w.status}</Badge>
                <span className="max-w-[14rem] truncate font-mono text-[10px]">{w.todos.join(", ")}</span>
              </button>
            ))}
            {grouped.ackedAssumptions.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => setSelectedRef({ kind: "assumption", id: a.id })}
                className="bg-card hover:border-primary/50 flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
              >
                <span className="font-mono text-[10px]">{a.id}</span>
                <Badge variant="secondary" className="h-4 px-1 text-[9px]">ack</Badge>
                <span className="max-w-[14rem] truncate">{a.value}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <KanbanCardDrawer
        selected={selected}
        logs={selected?.kind === "worker" ? (logsByCard[selected.worker.id] ?? []) : []}
        onClose={() => setSelectedRef(null)}
        onCancelCard={(targetId) => onControl("cancel", targetId)}
        onRefreshLog={onRequestLog}
      />
    </div>
  );
}
