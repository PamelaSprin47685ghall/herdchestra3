import { useEffect } from "react";
import { BanIcon, CheckCircle2Icon, RefreshCwIcon, ShieldAlertIcon, TerminalIcon } from "lucide-react";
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
import type { KanbanCard, KanbanLogEntry, KanbanTriageItem } from "../protocol/types";

export type SelectedKanbanItem =
  | { kind: "card"; card: KanbanCard }
  | { kind: "triage"; triage: KanbanTriageItem }
  | null;

const ACTIVE_COLUMNS: Record<string, true> = {
  todo: true,
  "in-progress": true,
  "in-review": true,
};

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
  onCancelCard: (cardId: string) => void;
  onRefreshLog: (cardId: string) => void;
}) {
  const cardId = selected?.kind === "card" ? selected.card.id : null;

  useEffect(() => {
    if (cardId) onRefreshLog(cardId);
  }, [cardId, onRefreshLog]);

  return (
    <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="flex w-[min(36rem,95vw)] flex-col gap-0 p-0 sm:max-w-[36rem]">
        {selected?.kind === "triage" && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="font-mono text-[11px]">{selected.triage.id}</Badge>
                <Badge variant="secondary" className="text-[11px]">{selected.triage.kind}</Badge>
                {selected.triage.fromCardId && (
                  <Badge variant="outline" className="font-mono text-[10px]">from {selected.triage.fromCardId}</Badge>
                )}
              </div>
              <SheetTitle className="mt-1 text-base">{selected.triage.title}</SheetTitle>
              <SheetDescription className="font-mono text-[11px]">
                gen={selected.triage.gen} · {selected.triage.presented ? "presented to Steward" : "pending Steward wake"}
              </SheetDescription>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1 px-5 py-4">
              <div className="space-y-4 text-sm">
                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">
                    Proposal Body
                  </h3>
                  <pre className="bg-muted/40 whitespace-pre-wrap break-words rounded-lg border p-3 font-sans text-xs leading-relaxed">
                    {selected.triage.body || "(empty)"}
                  </pre>
                </section>
                {selected.triage.scope.length > 0 && (
                  <section>
                    <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">
                      Scope Hints
                    </h3>
                    <div className="flex flex-wrap gap-1.5">
                      {selected.triage.scope.map((file) => (
                        <Badge key={file} variant="outline" className="font-mono text-[11px]">{file}</Badge>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            </ScrollArea>
          </>
        )}

        {selected?.kind === "card" && (
          <>
            <SheetHeader className="border-b px-5 py-4">
              <div className="flex items-center justify-between gap-2 pr-6">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="font-mono text-[11px]">{selected.card.id}</Badge>
                  <Badge variant="secondary" className="text-[11px]">{selected.card.column}</Badge>
                  <Badge variant="outline" className="font-mono text-[10px]">gen {selected.card.gen}</Badge>
                  {selected.card.revisions > 0 && (
                    <Badge variant="outline" className="font-mono text-[10px] text-amber-500">
                      rev {selected.card.revisions}
                    </Badge>
                  )}
                  {!selected.card.review && (
                    <Badge variant="outline" className="text-[10px]">L0 no-review</Badge>
                  )}
                </div>
                {Boolean(ACTIVE_COLUMNS[selected.card.column]) && (
                  <Button
                    variant="destructive"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => onCancelCard(selected.card.id)}
                  >
                    <BanIcon className="size-3.5" />
                    Cancel
                  </Button>
                )}
              </div>
              <SheetTitle className="mt-1 text-base">{selected.card.title}</SheetTitle>
              <SheetDescription className="font-mono text-[11px]">
                epoch={selected.card.epoch}
                {selected.card.sourceTriageIds.length > 0
                  ? ` · from ${selected.card.sourceTriageIds.join(", ")}`
                  : ""}
              </SheetDescription>
            </SheetHeader>

            <ScrollArea className="min-h-0 flex-1 px-5 py-4">
              <div className="space-y-4 text-sm">
                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">
                    Mission
                  </h3>
                  <p className="bg-muted/35 whitespace-pre-wrap rounded-lg border p-3 text-xs leading-relaxed">
                    {selected.card.mission}
                  </p>
                </section>

                <section>
                  <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">
                    Guarded Commands ({selected.card.guards.length})
                  </h3>
                  <ol className="space-y-1.5">
                    {selected.card.guards.map((guard, idx) => (
                      <li key={idx} className="bg-card rounded-md border px-3 py-2 text-xs leading-relaxed">
                        <span className="text-muted-foreground mr-2 font-mono">{idx + 1}.</span>
                        {guard}
                      </li>
                    ))}
                  </ol>
                </section>

                <section>
                  <h3 className="text-muted-foreground mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide">
                    <CheckCircle2Icon className="size-3.5 text-emerald-500" />
                    AI Manual Checks ({selected.card.checks.length})
                  </h3>
                  <ol className="space-y-1.5">
                    {selected.card.checks.map((check, idx) => (
                      <li key={idx} className="bg-card rounded-md border px-3 py-2 text-xs leading-relaxed">
                        <span className="text-muted-foreground mr-2 font-mono">{idx + 1}.</span>
                        {check}
                      </li>
                    ))}
                  </ol>
                </section>

                {selected.card.scope.length > 0 && (
                  <section>
                    <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">
                      Scope
                    </h3>
                    <div className="flex flex-wrap gap-1.5">
                      {selected.card.scope.map((file) => (
                        <Badge key={file} variant="outline" className="font-mono text-[11px]">{file}</Badge>
                      ))}
                    </div>
                  </section>
                )}

                {selected.card.lastFeedback && (
                  <section>
                    <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-500">
                      <ShieldAlertIcon className="size-3.5" />
                      Verifier REVISE Feedback
                    </h3>
                    <pre className="whitespace-pre-wrap break-words rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 font-sans text-xs leading-relaxed">
                      {selected.card.lastFeedback}
                    </pre>
                  </section>
                )}

                {(selected.card.report || selected.card.workerReport) && (
                  <section>
                    <h3 className="text-muted-foreground mb-1.5 text-xs font-semibold uppercase tracking-wide">
                      {selected.card.report ? "Final Report" : "Worker Delivery Note"}
                    </h3>
                    <pre className="bg-muted/40 whitespace-pre-wrap break-words rounded-lg border p-3 font-sans text-xs leading-relaxed">
                      {selected.card.report ?? selected.card.workerReport}
                    </pre>
                  </section>
                )}

                <section>
                  <div className="mb-1.5 flex items-center justify-between">
                    <h3 className="text-muted-foreground flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide">
                      <TerminalIcon className="size-3.5" />
                      Card Execution Log ({logs.length})
                    </h3>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 gap-1 px-2 text-[11px]"
                      onClick={() => onRefreshLog(selected.card.id)}
                    >
                      <RefreshCwIcon className="size-3" />
                      Refresh
                    </Button>
                  </div>
                  {logs.length === 0 ? (
                    <div className="text-muted-foreground rounded-lg border border-dashed p-3 text-center text-xs">
                      No execution log lines recorded yet (`.kanban/cards/{selected.card.id}.log`).
                    </div>
                  ) : (
                    <div className="bg-muted/30 max-h-64 space-y-1.5 overflow-y-auto rounded-lg border p-2.5 font-mono text-[11px]">
                      {logs.map((entry, idx) => (
                        <div key={idx} className="border-b border-border/40 pb-1.5 last:border-b-0 last:pb-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-muted-foreground text-[10px]">{formatTime(entry.t)}</span>
                            <Badge variant={entry.isError || entry.error ? "destructive" : "secondary"} className="h-4 px-1 text-[9px]">
                              {entry.type}{entry.toolName ? `:${entry.toolName}` : entry.stage ? `:${entry.stage}` : ""}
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
