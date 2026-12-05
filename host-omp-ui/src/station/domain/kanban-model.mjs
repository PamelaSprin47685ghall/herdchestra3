// Pure Herdchestra 3 whiteboard (`F / T / A / W`) normalizer for host-omp-ui
// (zero imports of host-omp or core).

const VALID_ACTIONS = new Set(["pause", "resume", "stop", "cancel"]);
const NON_WS_RE = /\S/;

export function isValidKanbanAction(action) {
  return typeof action === "string" && VALID_ACTIONS.has(action);
}

function asStringList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string" && item.trim().length > 0)
    .map((s) => s.trim());
}

function computeFactMeta(fact, todos) {
  if (typeof fact.status === "string" && typeof fact.coverageRatio === "number") {
    return {
      status: fact.status,
      covered: Boolean(fact.covered),
      coverageRatio: fact.coverageRatio,
      coveringTodoIds: asStringList(fact.coveringTodoIds),
      uncoveredSnippets: asStringList(fact.uncoveredSnippets),
    };
  }
  const raw = typeof fact.value === "string" ? fact.value : "";
  const mask = new Uint8Array(raw.length);
  const coveringTodoIds = [];
  for (const t of todos) {
    if (t.kind !== "root" || t.sourceFactId !== fact.id || typeof t.key !== "string" || !t.key) continue;
    let from = 0;
    let hit = false;
    while (from <= raw.length - t.key.length) {
      const idx = raw.indexOf(t.key, from);
      if (idx === -1) break;
      hit = true;
      mask.fill(1, idx, idx + t.key.length);
      from = idx + 1;
    }
    if (hit) coveringTodoIds.push(t.id);
  }
  let total = 0;
  let coveredCount = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (!NON_WS_RE.test(raw[i])) continue;
    total += 1;
    if (mask[i] === 1) coveredCount += 1;
  }
  const covered = coveredCount === total;
  const allDone =
    covered &&
    (total === 0 || coveringTodoIds.length > 0) &&
    coveringTodoIds.every((id) => todos.find((t) => t.id === id)?.status === "done");
  return {
    status: !covered ? "open" : allDone ? "done" : "covered",
    covered,
    coverageRatio: total === 0 ? 1 : coveredCount / total,
    coveringTodoIds,
    uncoveredSnippets: asStringList(fact.uncoveredSnippets),
  };
}

function normalizeTodos(rawTodos, workers) {
  if (!Array.isArray(rawTodos)) return [];
  const rawList = rawTodos.filter((t) => t && typeof t === "object" && typeof t.id === "string");
  const statusById = new Map(rawList.map((t) => [t.id, typeof t.status === "string" ? t.status : "pending"]));
  const workerByTodo = new Map();
  for (const w of workers) {
    if (w.status !== "queued" && w.status !== "running") continue;
    for (const id of w.todos) {
      if (id.startsWith("T-")) workerByTodo.set(id, w.id);
    }
  }

  return rawList.map((t) => {
    const kind = t.kind === "derived" || Array.isArray(t.key) ? "derived" : "root";
    const key = kind === "derived" ? asStringList(t.key) : typeof t.key === "string" ? t.key : "";
    const dependAll = asStringList(t.dependAll ?? t.depend);
    const depend = Array.isArray(t.depend)
      ? asStringList(t.depend)
      : dependAll.filter((depId) => statusById.get(depId) !== "done");
    const status = typeof t.status === "string" ? t.status : "pending";
    const inWorkerId = typeof t.inWorkerId === "string" ? t.inWorkerId : (workerByTodo.get(t.id) ?? null);
    const ready = status === "pending" && depend.length === 0 && !inWorkerId;
    return {
      id: t.id,
      kind,
      sourceFactId: typeof t.sourceFactId === "string" ? t.sourceFactId : null,
      key,
      value: typeof t.value === "string" ? t.value : "",
      dependAll,
      depend,
      status,
      ready,
      inWorkerId,
      note: typeof t.note === "string" ? t.note : null,
      createdBy: typeof t.createdBy === "string" ? t.createdBy : "steward",
      createdAt: typeof t.createdAt === "number" ? t.createdAt : 0,
      updatedAt: typeof t.updatedAt === "number" ? t.updatedAt : 0,
    };
  });
}

function normalizeFacts(rawFacts, todos) {
  if (!Array.isArray(rawFacts)) return [];
  const out = [];
  for (const f of rawFacts) {
    if (!f || typeof f !== "object" || typeof f.id !== "string") continue;
    const meta = computeFactMeta(f, todos);
    out.push({
      id: f.id,
      value: typeof f.value === "string" ? f.value : "",
      ...meta,
      createdAt: typeof f.createdAt === "number" ? f.createdAt : 0,
    });
  }
  return out;
}

function normalizeAssumptions(rawAssumptions) {
  if (!Array.isArray(rawAssumptions)) return [];
  const out = [];
  for (const a of rawAssumptions) {
    if (!a || typeof a !== "object" || typeof a.id !== "string") continue;
    out.push({
      id: a.id,
      kind: typeof a.kind === "string" ? a.kind : "side",
      fromWorkerId: typeof a.fromWorkerId === "string" ? a.fromWorkerId : null,
      key: asStringList(a.key),
      value: typeof a.value === "string" ? a.value : "",
      ack: Boolean(a.ack),
      presented: Boolean(a.presented),
      createdAt: typeof a.createdAt === "number" ? a.createdAt : 0,
    });
  }
  return out;
}

function normalizeWorkers(rawWorkers) {
  if (!Array.isArray(rawWorkers)) return [];
  const out = [];
  for (const w of rawWorkers) {
    if (!w || typeof w !== "object" || typeof w.id !== "string") continue;
    out.push({
      id: w.id,
      status: typeof w.status === "string" ? w.status : "queued",
      todos: asStringList(w.todos),
      model: typeof w.model === "string" ? w.model : null,
      epoch: typeof w.epoch === "number" ? w.epoch : 0,
      resurrectCount: typeof w.resurrectCount === "number" ? w.resurrectCount : 0,
      contextUsage: w.contextUsage ?? null,
      createdAt: typeof w.createdAt === "number" ? w.createdAt : 0,
      updatedAt: typeof w.updatedAt === "number" ? w.updatedAt : 0,
    });
  }
  return out;
}

export function normalizeKanbanBoard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const workers = normalizeWorkers(raw.workers);
  const todos = normalizeTodos(raw.todos, workers);
  const facts = normalizeFacts(raw.facts, todos);
  const assumptions = normalizeAssumptions(raw.assumptions);

  const factsOpen = facts.filter((f) => f.status === "open").length;
  const factsCovered = facts.filter((f) => f.status === "covered").length;
  const factsDone = facts.filter((f) => f.status === "done").length;

  const todosReady = todos.filter((t) => t.ready).length;
  const todosBlockedOnDep = todos.filter((t) => t.status === "pending" && !t.ready && !t.inWorkerId).length;
  const todosInWorker = todos.filter((t) => t.status === "pending" && Boolean(t.inWorkerId)).length;
  const todosDone = todos.filter((t) => t.status === "done").length;
  const todosBlocked = todos.filter((t) => t.status === "blocked").length;

  const assumptionsOpen = assumptions.filter((a) => !a.ack).length;
  const workersQueued = workers.filter((w) => w.status === "queued").length;
  const workersRunning = workers.filter((w) => w.status === "running").length;

  const counts = {
    facts: facts.length,
    factsOpen,
    factsCovered,
    factsDone,
    todos: todos.length,
    todosReady,
    todosBlockedOnDep,
    todosInWorker,
    todosDone,
    todosBlocked,
    assumptions: assumptions.length,
    assumptionsOpen,
    workers: workers.length,
    workersQueued,
    workersRunning,
    // Summary badge compatibility
    triage: factsOpen + assumptionsOpen,
    todo: todosReady + todosBlockedOnDep,
    inProgress: workersRunning,
    inReview: 0,
    done: todosDone,
    blocked: todosBlocked,
  };

  const limitsRaw = raw.limits && typeof raw.limits === "object" ? raw.limits : {};
  const limits = {
    maxTodos: typeof limitsRaw.maxTodos === "number" ? limitsRaw.maxTodos : Infinity,
    maxConcurrent: typeof limitsRaw.maxConcurrent === "number" ? limitsRaw.maxConcurrent : Infinity,
  };

  const active =
    factsOpen > 0 ||
    todos.some((t) => t.status === "pending") ||
    assumptionsOpen > 0 ||
    workersQueued > 0 ||
    workersRunning > 0;

  return {
    version: typeof raw.version === "number" ? raw.version : 4,
    revision: typeof raw.revision === "number" ? raw.revision : 0,
    limits,
    turnTodosCreated: typeof raw.turnTodosCreated === "number" ? raw.turnTodosCreated : 0,
    enginePaused: Boolean(raw.enginePaused),
    globalPause: Boolean(raw.globalPause),
    pauseReason: typeof raw.pauseReason === "string" ? raw.pauseReason : null,
    runningCount: typeof raw.runningCount === "number" ? raw.runningCount : workersRunning,
    readyFrontier: todos.filter((t) => t.ready).map((t) => t.id),
    active,
    counts,
    facts,
    todos,
    assumptions,
    workers,
  };
}
