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

import { existsSync, lstatSync, readdirSync, watch } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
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

// Hydrate documents independently of board revisions; SKILL.md is authoritative.
function summaryFromContent(content, fallback) {
  try {
    const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(content);
    if (header?.index === 0) {
      const data = Bun.YAML.parse(header[1]);
      if (typeof data?.description === "string" && data.description.trim()) return data.description.trim();
    }
  } catch { /* Optional frontmatter is never required. */ }
  return fallback;
}

// Role documents are opaque. Do not follow symlinks within their card tree.
async function readDeliverable(root, id, role) {
  const cardDir = path.join(root, "cards", id);
  const dir = path.join(cardDir, role);
  try {
    for (const part of [root, path.join(root, "cards"), cardDir, dir]) {
      const info = await lstat(part);
      if (!info.isDirectory() || info.isSymbolicLink()) return null;
    }
    const skill = path.join(dir, "SKILL.md");
    const info = await lstat(skill);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    const content = await readFile(skill, "utf8");
    const files = [];
    async function visit(folder, prefix = "") {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await visit(path.join(folder, entry.name), relative);
        else if (entry.isFile() && relative !== "SKILL.md") files.push(relative);
      }
    }
    await visit(dir);
    let name = null;
    let summary = null;
    try {
      const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(content);
      if (header?.index === 0) {
        const data = Bun.YAML.parse(header[1]);
        if (typeof data?.name === "string" && data.name.trim()) name = data.name.trim();
        if (typeof data?.description === "string" && data.description.trim()) summary = data.description.trim();
      }
    } catch { /* Optional metadata. */ }
    return { content, name, summary, files: files.sort() };
  } catch { return null; }
}

async function hydrateBoard(board, cwd) {
  if (!board || typeof board !== "object") return board;
  const root = path.resolve(cwd || ".", board.docsRoot || ".kanban");
  const hydrate = async (item, kind) => {
    if (!item || typeof item !== "object" || typeof item.id !== "string") return item;
    const fallback = item.title || item.id;
    let content;
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item.id)) {
      try {
        const kindDir = path.join(root, kind);
        const entityDir = path.join(kindDir, item.id);
        for (const dir of [root, kindDir, entityDir]) {
          const info = await lstat(dir);
          if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Symlink or non-directory in document path");
        }
        const skill = path.join(entityDir, "SKILL.md");
        const info = await lstat(skill);
        if (info.isFile() && !info.isSymbolicLink()) content = await readFile(skill, "utf8");
      } catch { /* Missing or unsafe document: retain legacy board content. */ }
    }
    if (content === undefined) {
      content = typeof item.content === "string" ? item.content : kind === "triage"
        ? (item.body || "")
        : [item.mission, ...(item.guards || []), ...(item.checks || [])].filter(Boolean).join("\n\n");
    }
    const result = { ...item, content, summary: summaryFromContent(content, fallback) };
    if (kind === "cards") {
      const validId = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item.id);
      [result.devopsDeliverable, result.qaDeliverable] = validId
        ? await Promise.all([readDeliverable(root, item.id, "devops"), readDeliverable(root, item.id, "qa")])
        : [null, null];
    }
    return result;
  };
  return { ...board,
    cards: await Promise.all((board.cards || []).map((item) => hydrate(item, "cards"))),
    triage: await Promise.all((board.triage || []).map((item) => hydrate(item, "triage"))),
  };
}

// Watch existing ancestors as well as entity directories, so creation and atomic
// replacement of directories/files both cause the watcher set to be rebuilt.
function watchBoardFiles(cwd, getBoard, refresh, record) {
  let timer = null;
  const watchers = new Map();
  const base = kanbanPaths(cwd)?.dir;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { sync(); refresh(); }, DEBOUNCE_MS);
    timer.unref?.();
  };
  const sync = () => {
    if (!base) return;
    const board = getBoard();
    const root = path.resolve(cwd, board?.docsRoot || ".kanban");
    const dirs = new Set([path.resolve(cwd), base, root, path.dirname(root)]);
    const addTree = (dir) => {
      try {
        const info = lstatSync(dir);
        if (!info.isDirectory() || info.isSymbolicLink()) return;
        dirs.add(dir);
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) addTree(path.join(dir, entry.name));
        }
      } catch { /* Missing or concurrently replaced directory. */ }
    };
    for (const kind of ["cards", "triage"]) {
      dirs.add(path.join(root, kind));
      for (const item of board?.[kind] || []) {
        if (typeof item?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item.id)) {
          const entity = path.join(root, kind, item.id);
          try {
            const info = lstatSync(entity);
            if (info.isDirectory() && !info.isSymbolicLink()) {
              dirs.add(entity);
              if (kind === "cards") for (const role of ["devops", "qa"]) addTree(path.join(entity, role));
            }
          } catch { /* Ancestor watcher will notice creation. */ }
        }
      }
    }
    for (const [dir, watcher] of watchers) {
      if (!dirs.has(dir) || !existsSync(dir)) { watcher.close(); watchers.delete(dir); }
    }
    for (const dir of dirs) {
      if (watchers.has(dir) || !existsSync(dir)) continue;
      try { watchers.set(dir, watch(dir, schedule)); } catch (error) { record?.("kanban-watch", error); }
    }
  };
  sync();
  return { sync, dispose() { clearTimeout(timer); for (const watcher of watchers.values()) watcher.close(); watchers.clear(); } };
}

// The observer follows the SESSION's canonical project directory, not the
// process launch directory. `cwd` may be a string or a zero-arg getter; after a
// cross-directory resume the recorded session cwd is the only correct board
// root, and it can change over the observer's lifetime (session switch).
export function createKanbanObserver({ pi, cwd, onBoard, record }) {
  let disposed = false;
  let latest = 0;
  let lastRevision = null;
  let currentBoard = null;
  let fileWatcher;
  let watcherCwd = null;

  const resolveCwd = () => (typeof cwd === "function" ? cwd() : cwd);

  // A changed canonical directory invalidates both the cached board and the
  // filesystem watcher: they describe a different project's `.kanban` tree.
  const syncWatcher = () => {
    const next = resolveCwd();
    if (next === watcherCwd && fileWatcher) {
      fileWatcher.sync();
      return;
    }
    watcherCwd = next;
    currentBoard = null;
    lastRevision = null;
    fileWatcher?.dispose();
    fileWatcher = watchBoardFiles(next, () => currentBoard, refresh, record);
  };

  const deliver = async (board, fromBus = false) => {
    if (disposed || !board) return;
    const revision = Number(board.revision);
    if (!fromBus && Number.isFinite(revision) && lastRevision !== null && revision < lastRevision) return;
    if (Number.isFinite(revision)) lastRevision = revision;
    else if (fromBus) lastRevision = null;
    currentBoard = board;
    syncWatcher();
    const ticket = ++latest;
    try {
      const hydrated = await hydrateBoard(board, resolveCwd());
      if (!disposed && ticket === latest) onBoard?.(hydrated);
    } catch (error) { record?.("kanban-observer", error); }
  };
  const refresh = () => {
    // A canonical-cwd change must drop the cached board before comparing
    // revisions: two projects share the same low revision numbers, so the stale
    // cache would otherwise win the comparison and mask the switch entirely.
    syncWatcher();
    const ticket = ++latest;
    void readKanbanBoardFile(resolveCwd()).then((board) => {
      if (disposed || ticket !== latest) return;
      const revision = Number(board?.revision);
      if (currentBoard && (!board || (lastRevision !== null && Number.isFinite(revision) && revision <= lastRevision))) {
        void deliver(currentBoard, true);
      } else void deliver(board);
    }).catch((error) => record?.("kanban-observer-disk", error));
  };
  const unsubscribeBus = subscribeBus(pi, (board) => { void deliver(board, true); });
  refresh();
  syncWatcher();
  return Object.freeze({ refresh, dispose() {
    if (disposed) return;
    disposed = true;
    try { unsubscribeBus(); } catch { /* Optional bus. */ }
    fileWatcher?.dispose();
  } });
}
