// Orthogonal Kanban board observer & card log reader for host-omp-ui.
//
// Zero imports of `host-omp` or core `src/`: observes live updates through OMP's
// shared `pi.events` channel (`kanban:board`) and reads `.kanban/board.json` +
// `.kanban/cards/<id>.log` from disk as a fallback/hydration source.

import { existsSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const KANBAN_BOARD_CHANNEL = "kanban:board";
export const KANBAN_COMMAND_CHANNEL = "kanban:command";

function safeLogName(cardId) {
  const cleaned = String(cardId ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  return `${cleaned}.log`;
}

export async function readKanbanBoardFile(cwd) {
  if (typeof cwd !== "string" || !cwd) return null;
  const file = path.join(path.resolve(cwd), ".kanban", "board.json");
  try {
    const raw = await readFile(file, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function readKanbanCardLogFile(cwd, cardId, { tailLines = 200 } = {}) {
  if (typeof cwd !== "string" || !cwd) return [];
  const filename = safeLogName(cardId);
  if (!filename) return [];
  const file = path.join(path.resolve(cwd), ".kanban", "cards", filename);
  try {
    const raw = await readFile(file, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const slice = tailLines > 0 && lines.length > tailLines ? lines.slice(-tailLines) : lines;
    return slice.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { t: 0, type: "raw", text: line };
      }
    });
  } catch {
    return [];
  }
}

export function emitKanbanCommand(pi, command) {
  if (typeof pi?.events?.emit !== "function") return false;
  pi.events.emit(KANBAN_COMMAND_CHANNEL, command);
  return true;
}

export function createKanbanObserver({ pi, cwd, onBoard, record }) {
  let disposed = false;
  let unsubscribeBus = null;
  let dirWatcher = null;
  let debounceTimer = null;

  const deliver = (board) => {
    if (disposed || !board) return;
    try {
      onBoard?.(board);
    } catch (error) {
      record?.("kanban-observer", error);
    }
  };

  const refreshFromDisk = () => {
    void readKanbanBoardFile(cwd)
      .then((board) => deliver(board))
      .catch((error) => record?.("kanban-observer-disk", error));
  };

  if (typeof pi?.events?.on === "function") {
    const handler = (snapshot) => deliver(snapshot);
    const unsub = pi.events.on(KANBAN_BOARD_CHANNEL, handler);
    unsubscribeBus = typeof unsub === "function"
      ? unsub
      : () => pi.events.off?.(KANBAN_BOARD_CHANNEL, handler);
    try {
      pi.events.emit?.(KANBAN_COMMAND_CHANNEL, { action: "snapshot" });
    } catch {
      // Optional peer plugin may not be loaded.
    }
  }

  refreshFromDisk();

  const kanbanDir = typeof cwd === "string" && cwd ? path.join(path.resolve(cwd), ".kanban") : null;
  if (kanbanDir && existsSync(kanbanDir)) {
    try {
      dirWatcher = watch(kanbanDir, (_event, filename) => {
        if (disposed) return;
        if (filename && filename !== "board.json") return;
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(refreshFromDisk, 80);
        debounceTimer.unref?.();
      });
    } catch (error) {
      record?.("kanban-watch", error);
    }
  }

  return Object.freeze({
    refresh: refreshFromDisk,
    dispose() {
      disposed = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      try {
        unsubscribeBus?.();
      } catch {
        // Ignore teardown errors.
      }
      try {
        dirWatcher?.close?.();
      } catch {
        // Ignore teardown errors.
      }
      unsubscribeBus = null;
      dirWatcher = null;
    },
  });
}
