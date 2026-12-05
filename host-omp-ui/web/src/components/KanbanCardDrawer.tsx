import { useEffect } from "react";
import { BanIcon, RefreshCwIcon, TerminalIcon } from "lucide-react";
import { Badge } from "@herd/deer-flow-ui/ui/badge";
import { Button } from "@herd/deer-flow-ui/ui/button";
import { ScrollArea } from "@herd/deer-flow-ui/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@herd/deer-flow-ui/ui/sheet";
import type {
  KanbanAssumptionItem,
  KanbanFactItem,
  KanbanLogEntry,
  KanbanTodoNode,
  KanbanWorkerSlot,
} from "../protocol/types";

export type SelectedKanbanItem =
  | { kind: "fact"; fact: KanbanFactItem }
  | { kind: "todo"; todo: KanbanTodoNode }
  | { kind: "assumption"; assumption: KanbanAssumptionItem }
  | { kind: "worker"; worker: KanbanWorkerSlot }
  | null;

function formatTime(ts: number) {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

export function KanbanCardDrawer({
  selected,
  logs,
  onClose,
  onCancelCard,
  onRefreshLog,
}: {
  selected: SelectedKanbanItem;
  logs: KanbanLogEntry[];
  onClose: () => void;
  onCancelCard: (id: string) => void;
  onRefreshLog: (id: string) => void;
}) {
  const workerId = selected?.kind === "worker" ? selected.worker.id : null;

  useEffect(() => {
    if (workerId) onRefreshLog(workerId);
  }, [workerId, onRefreshLog]);

  return (
    <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="flex w-[min(36rem,95vw)] flex-col gap-0 p-0 sm:max-w-[36rem]">
        {selected?.kind === "fact" && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="font-mono text-[11px]">todo://{selected.fact.id}</Badge>
                <Badge variant="secondary" className="text-[11px]">
                  {selected.fact.status} · {Math.round((selected.fact.coverageRatio ?? 0) * 100)}%
                </Badge>
              </div>
              <SheetTitle className="mt-1 text-base">User Fact ({selected.fact.id})</SheetTitle>
              <SheetDescription className="font-mono text-[11px]">
                Immutable user ground truth · {selected.fact.coveringTodoIds.length} covering root Todo(s)
              </SheetDescription>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1 px-5 py-4">
              <div className="space-y-4 text-sm">
                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">/value</h3>
                  <pre className="bg-muted/40 whitespace-pre-wrap break-words rounded-lg border p-3 font-sans text-xs leading-relaxed">
                    {selected.fact.value}
                  </pre>
                </section>
                {selected.fact.uncoveredSnippets.length > 0 && (
                  <section>
                    <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-amber-500">
                      Uncovered Non-Whitespace Residual
                    </h3>
                    <div className="space-y-1.5">
                      {selected.fact.uncoveredSnippets.map((snippet, idx) => (
                        <pre key={idx} className="whitespace-pre-wrap break-words rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 font-mono text-xs">
                          {snippet}
                        </pre>
                      ))}
                    </div>
                  </section>
                )}
                {selected.fact.coveringTodoIds.length > 0 && (
                  <section>
                    <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">
                      Covering Root Todos
                    </h3>
                    <div className="flex flex-wrap gap-1.5">
                      {selected.fact.coveringTodoIds.map((tid) => (
                        <Badge key={tid} variant="outline" className="font-mono text-[11px]">{tid}</Badge>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            </ScrollArea>
          </>
        )}

        {selected?.kind === "todo" && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <div className="flex items-center justify-between gap-2 pr-6">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="font-mono text-[11px]">todo://{selected.todo.id}</Badge>
                  <Badge variant="secondary" className="text-[11px]">{selected.todo.status}</Badge>
                  <Badge variant="outline" className="font-mono text-[10px]">{selected.todo.kind}</Badge>
                  {selected.todo.ready && <Badge variant="outline" className="text-[10px] text-emerald-500">ready</Badge>}
                </div>
                {selected.todo.status === "pending" && (
                  <Button
                    variant="destructive"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => onCancelCard(selected.todo.id)}
                  >
                    <BanIcon className="size-3.5" />
                    Block
                  </Button>
                )}
              </div>
              <SheetTitle className="mt-1 text-base">{selected.todo.id}</SheetTitle>
              <SheetDescription className="font-mono text-[11px]">
                createdBy={selected.todo.createdBy}
                {selected.todo.sourceFactId ? ` · source=${selected.todo.sourceFactId}` : ""}
                {selected.todo.inWorkerId ? ` · active in ${selected.todo.inWorkerId}` : ""}
              </SheetDescription>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1 px-5 py-4">
              <div className="space-y-4 text-sm">
                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">/key</h3>
                  {Array.isArray(selected.todo.key) ? (
                    <div className="flex flex-wrap gap-1.5">
                      {selected.todo.key.map((ref) => (
                        <Badge key={ref} variant="outline" className="font-mono text-[11px]">{ref}</Badge>
                      ))}
                    </div>
                  ) : (
                    <pre className="bg-muted/40 whitespace-pre-wrap break-words rounded-lg border p-3 font-sans text-xs leading-relaxed">
                      {selected.todo.key}
                    </pre>
                  )}
                </section>
                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">/value (Acceptance Criterion)</h3>
                  <pre className="bg-muted/40 whitespace-pre-wrap break-words rounded-lg border p-3 font-sans text-xs leading-relaxed">
                    {selected.todo.value}
                  </pre>
                </section>
                {selected.todo.depend.length > 0 && (
                  <section>
                    <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">
                      Unfinished /depend
                    </h3>
                    <div className="flex flex-wrap gap-1.5">
                      {selected.todo.depend.map((dep) => (
                        <Badge key={dep} variant="outline" className="font-mono text-[11px] text-amber-500">{dep}</Badge>
                      ))}
                    </div>
                  </section>
                )}
                {selected.todo.note && (
                  <section>
                    <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">/note</h3>
                    <pre className="bg-muted/40 whitespace-pre-wrap break-words rounded-lg border p-3 font-sans text-xs leading-relaxed">
                      {selected.todo.note}
                    </pre>
                  </section>
                )}
              </div>
            </ScrollArea>
          </>
        )}

        {selected?.kind === "assumption" && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="font-mono text-[11px]">todo://{selected.assumption.id}</Badge>
                <Badge variant="secondary" className="text-[11px]">{selected.assumption.kind}</Badge>
                <Badge variant="outline" className="text-[10px]">{selected.assumption.ack ? "ack" : "open"}</Badge>
              </div>
              <SheetTitle className="mt-1 text-base">Assumption ({selected.assumption.id})</SheetTitle>
              <SheetDescription className="font-mono text-[11px]">
                {selected.assumption.fromWorkerId ? `from ${selected.assumption.fromWorkerId} · ` : ""}
                refs=[{selected.assumption.key.join(", ")}]
              </SheetDescription>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1 px-5 py-4">
              <div className="space-y-4 text-sm">
                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">/key (Referenced Entities)</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {selected.assumption.key.map((ref) => (
                      <Badge key={ref} variant="outline" className="font-mono text-[11px]">{ref}</Badge>
                    ))}
                  </div>
                </section>
                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">/value (Raw Hypothesis / Evidence)</h3>
                  <pre className="bg-muted/40 whitespace-pre-wrap break-words rounded-lg border p-3 font-sans text-xs leading-relaxed">
                    {selected.assumption.value}
                  </pre>
                </section>
              </div>
            </ScrollArea>
          </>
        )}

        {selected?.kind === "worker" && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <div className="flex items-center justify-between gap-2 pr-6">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="font-mono text-[11px]">{selected.worker.id}</Badge>
                  <Badge variant="secondary" className="text-[11px]">{selected.worker.status}</Badge>
                  <Badge variant="outline" className="font-mono text-[10px]">epoch {selected.worker.epoch}</Badge>
                  {selected.worker.resurrectCount > 0 && (
                    <Badge variant="outline" className="font-mono text-[10px]">
                      resurrect #{selected.worker.resurrectCount}
                    </Badge>
                  )}
                </div>
                {(selected.worker.status === "running" || selected.worker.status === "queued") && (
                  <Button
                    variant="destructive"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => onCancelCard(selected.worker.id)}
                  >
                    <BanIcon className="size-3.5" />
                    Cancel
                  </Button>
                )}
              </div>
              <SheetTitle className="mt-1 text-base">Worker Slot {selected.worker.id}</SheetTitle>
              <SheetDescription className="font-mono text-[11px]">
                {selected.worker.model ?? "(default model)"}
              </SheetDescription>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1 px-5 py-4">
              <div className="space-y-4 text-sm">
                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">Assigned Todos</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {selected.worker.todos.map((tid) => (
                      <Badge key={tid} variant="outline" className="font-mono text-[11px]">{tid}</Badge>
                    ))}
                  </div>
                </section>
                {selected.worker.contextUsage != null && (
                  <section className="text-muted-foreground font-mono text-xs">
                    Context usage: {JSON.stringify(selected.worker.contextUsage)}
                  </section>
                )}
                <section>
                  <div className="mb-1.5 flex items-center justify-between">
                    <h3 className="text-muted-foreground flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide">
                      <TerminalIcon className="size-3.5" />
                      Worker Execution Log ({logs.length})
                    </h3>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 gap-1 px-2 text-[11px]"
                      onClick={() => onRefreshLog(selected.worker.id)}
                    >
                      <RefreshCwIcon className="size-3" />
                      Refresh
                    </Button>
                  </div>
                  {logs.length === 0 ? (
                    <div className="text-muted-foreground rounded-lg border border-dashed p-3 text-center text-xs">
                      No execution log lines recorded in memory yet.
                    </div>
                  ) : (
                    <div className="bg-muted/30 max-h-64 space-y-1.5 overflow-y-auto rounded-lg border p-2.5 font-mono text-[11px]">
                      {logs.map((entry, idx) => (
                        <div key={idx} className="border-b border-border/40 pb-1.5 last:border-b-0 last:pb-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-muted-foreground text-[10px]">{formatTime(entry.t)}</span>
                            <Badge variant={entry.isError || entry.error ? "destructive" : "secondary"} className="h-4 px-1 text-[9px]">
                              {entry.type}{entry.toolName ? `:${entry.toolName}` : ""}
                            </Badge>
                            {entry.currentTool && (
                              <span className="text-muted-foreground text-[10px]">{entry.currentTool}</span>
                            )}
                          </div>
                          {(entry.text || entry.error || entry.label) && (
                            <div className="mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-snug">
                              {entry.error ?? entry.text ?? entry.label}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            </ScrollArea>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
