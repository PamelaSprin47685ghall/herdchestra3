// Orthogonal Kanban board observer & card log reader for host-omp-ui.
//
// Zero imports of `host-omp` or core `src/`: observes live updates through OMP's
// shared `pi.events` channel (`kanban:board`) and reads `.kanban/board.json` +
// `.kanban/cards/<id>.log` from disk as a fallback/hydration source.
//
// Three boundaries, kept apart on purpose:
//   - the *files* (pure reads, no state),
//   - the *bus* (one subscription, one snapshot request),
//   - the *directory watcher* (debounce + teardown, owned by the observer).

import { existsSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const KANBAN_BOARD_CHANNEL = "kanban:board";
export const KANBAN_COMMAND_CHANNEL = "kanban:command";

const DEBOUNCE_MS = 80;

function safeLogName(cardId) {
  const cleaned = String(cardId ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  return `${cleaned}.log`;
}

function kanbanPaths(cwd) {
  if (typeof cwd !== "string" || !cwd) return null;
  const dir = path.join(path.resolve(cwd), ".kanban");
  return { dir, board: path.join(dir, "board.json"), cards: path.join(dir, "cards") };
}

export async function readKanbanBoardFile(cwd) {
  const paths = kanbanPaths(cwd);
  if (!paths) return null;
  try {
    return JSON.parse(await readFile(paths.board, "utf8"));
  } catch {
    return null;
  }
}

export async function readKanbanCardLogFile(cwd, cardId, { tailLines = 200 } = {}) {
  const paths = kanbanPaths(cwd);
  const filename = safeLogName(cardId);
  if (!paths || !filename) return [];
  try {
    const lines = (await readFile(path.join(paths.cards, filename), "utf8")).split(/\r?\n/).filter(Boolean);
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

// The bus subscription: returns one unsubscribe function and issues the
// snapshot request the optional peer plugin answers with.
function subscribeBus(pi, deliver) {
  if (typeof pi?.events?.on !== "function") return () => {};
  const handler = (snapshot) => deliver(snapshot);
  const unsubscribe = pi.events.on(KANBAN_BOARD_CHANNEL, handler);
  try {
    pi.events.emit?.(KANBAN_COMMAND_CHANNEL, { action: "snapshot" });
  } catch {
    // Optional peer plugin may not be loaded.
  }
  return typeof unsubscribe === "function"
    ? unsubscribe
    : () => pi.events.off?.(KANBAN_BOARD_CHANNEL, handler);
}

// The directory watcher: board.json only, debounced, and closed by `dispose`.
function watchBoardFile(dir, refresh, record) {
  if (!dir || !existsSync(dir)) return null;
  let timer = null;
  let watcher = null;
  const fire = () => {
    timer = setTimeout(refresh, DEBOUNCE_MS);
    timer.unref?.();
  };
  try {
    watcher = watch(dir, (_event, filename) => {
      if (filename && filename !== "board.json") return;
      clearTimeout(timer);
      fire();
    });
  } catch (error) {
    record?.("kanban-watch", error);
    return null;
  }
  return {
    dispose() {
      clearTimeout(timer);
      timer = null;
      try {
        watcher?.close?.();
      } catch {
        // Ignore teardown errors.
      }
      watcher = null;
    },
  };
}

export function createKanbanObserver({ pi, cwd, onBoard, record }) {
  let disposed = false;
  let unsubscribeBus = () => {};
  let fileWatcher = null;

  // Stale-read protection, two rules that cover each other:
  //   1. *order of starts* — every board read takes a monotonically increasing
  //      ticket when it begins and may only deliver while no newer read has
  //      begun, so a slow read cannot land after a fresher one.
  //   2. *order of content* — `revision` is monotonic within one board, so a
  //      disk read whose revision is older than a board already delivered is
  //      dropped. That is what catches a read that started later but observed
  //      an older file: the file watcher fires after a write while a newer bus
  //      push is already in hand.
  // The bus is authoritative and resets with the board (a fresh `.kanban`
  // restarts at revision 0), so it always delivers and re-bases the gate.
  let latest = 0;
  let lastRevision = null;

  const deliver = (board) => {
    if (disposed || !board) return;
    try {
      onBoard?.(board);
    } catch (error) {
      record?.("kanban-observer", error);
    }
  };

  const deliverFromBus = (board) => {
    if (disposed || !board) return;
    latest += 1;
    const revision = Number(board.revision);
    lastRevision = Number.isFinite(revision) ? revision : null;
    deliver(board);
  };

  const deliverFromDisk = (board) => {
    if (!board) return;
    const revision = Number(board.revision);
    if (Number.isFinite(revision) && lastRevision !== null && revision < lastRevision) return;
    if (Number.isFinite(revision)) lastRevision = revision;
    deliver(board);
  };

  const refresh = () => {
    const ticket = ++latest;
    void readKanbanBoardFile(cwd)
      .then((board) => {
        if (ticket !== latest) return;
        deliverFromDisk(board);
      })
      .catch((error) => record?.("kanban-observer-disk", error));
  };

  unsubscribeBus = subscribeBus(pi, deliverFromBus);
  refresh();
  fileWatcher = watchBoardFile(kanbanPaths(cwd)?.dir, refresh, record);

  return Object.freeze({
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        unsubscribeBus?.();
      } catch {
        // Ignore teardown errors.
      }
      unsubscribeBus = () => {};
      fileWatcher?.dispose();
      fileWatcher = null;
    },
  });
}
