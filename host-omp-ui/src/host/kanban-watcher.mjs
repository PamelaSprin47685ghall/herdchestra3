// Orthogonal whiteboard observer & in-memory Worker log bridge for host-omp-ui.
//
// Zero imports of `host-omp` or core `src/`, and zero `.kanban/` disk files:
//   - Observes live snapshots over OMP's `pi.events` (`kanban:board`) and live
//     Worker logs over `kanban:log`.
//   - Hydrates directly from the official `.jsonl` session branch (`herdchestra3:state`
//     custom entries via `getAdapter()?.branch?.()`) when opening/switching sessions.

export const KANBAN_BOARD_CHANNEL = "kanban:board";
export const KANBAN_COMMAND_CHANNEL = "kanban:command";
export const KANBAN_LOG_CHANNEL = "kanban:log";
export const JOURNAL_CUSTOM_TYPE = "herdchestra3:state";

export function emitKanbanCommand(pi, command) {
  if (typeof pi?.events?.emit !== "function") return false;
  pi.events.emit(KANBAN_COMMAND_CHANNEL, command);
  return true;
}

export function readBoardFromBranch(branchEntries = []) {
  if (!Array.isArray(branchEntries)) return null;
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (
      entry &&
      typeof entry === "object" &&
      entry.type === "custom" &&
      entry.customType === JOURNAL_CUSTOM_TYPE &&
      entry.data &&
      typeof entry.data === "object"
    ) {
      return entry.data;
    }
  }
  return null;
}

function subscribeChannel(pi, channel, handler) {
  if (typeof pi?.events?.on !== "function") return () => {};
  const unsub = pi.events.on(channel, handler);
  return typeof unsub === "function" ? unsub : () => pi.events.off?.(channel, handler);
}

export function createKanbanObserver({ pi, getAdapter, onBoard, onLog, record }) {
  let disposed = false;
  let lastRevision = null;
  const logsByWorker = new Map();

  const deliverBoard = (board, fromBus = false) => {
    if (disposed || !board || typeof board !== "object") return;
    const revision = Number(board.revision);
    if (!fromBus && Number.isFinite(revision) && lastRevision !== null && revision < lastRevision) return;
    if (Number.isFinite(revision)) lastRevision = revision;
    try {
      onBoard?.(board);
    } catch (error) {
      record?.("kanban-observer", error);
    }
  };

  const unsubBoard = subscribeChannel(pi, KANBAN_BOARD_CHANNEL, (snapshot) => {
    deliverBoard(snapshot, true);
  });

  const unsubLog = subscribeChannel(pi, KANBAN_LOG_CHANNEL, (payload) => {
    if (disposed || !payload || typeof payload !== "object") return;
    const id = payload.workerId ?? payload.cardId;
    if (typeof id !== "string" || !id) return;
    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    logsByWorker.set(id, entries);
    try {
      onLog?.({ cardId: id, workerId: id, requestId: payload.requestId, entries });
    } catch (error) {
      record?.("kanban-observer-log", error);
    }
  });

  const refresh = () => {
    if (disposed) return;
    lastRevision = null;
    try {
      const branch = getAdapter?.()?.branch?.() ?? [];
      const persisted = readBoardFromBranch(branch);
      if (persisted) deliverBoard(persisted, false);
    } catch (error) {
      record?.("kanban-observer-branch", error);
    }
    try {
      emitKanbanCommand(pi, { action: "snapshot" });
    } catch {
      // Optional peer plugin may not be loaded yet.
    }
  };

  const readCachedLog = (id, tailLines = 200) => {
    const entries = logsByWorker.get(id) ?? [];
    return tailLines > 0 && entries.length > tailLines ? entries.slice(-tailLines) : entries.slice();
  };

  refresh();

  return Object.freeze({
    refresh,
    readCachedLog,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        unsubBoard();
      } catch {
        /* ignore */
      }
      try {
        unsubLog();
      } catch {
        /* ignore */
      }
      logsByWorker.clear();
    },
  });
}
