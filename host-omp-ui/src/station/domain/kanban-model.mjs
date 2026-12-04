// Pure Kanban board view normalizer for host-omp-ui (zero imports of host-omp or core).

const VALID_ACTIONS = new Set(["pause", "resume", "stop", "cancel"]);

export function isValidKanbanAction(action) {
  return typeof action === "string" && VALID_ACTIONS.has(action);
}

function asStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string" && item.trim().length > 0).map((s) => s.trim());
}

function normalizeTriage(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    out.push({
      id: item.id,
      kind: typeof item.kind === "string" ? item.kind : "side",
      fromCardId: typeof item.fromCardId === "string" ? item.fromCardId : null,
      gen: typeof item.gen === "number" ? item.gen : 0,
      title: typeof item.title === "string" && item.title ? item.title : item.id,
      content: typeof item.content === "string" ? item.content : (typeof item.body === "string" ? item.body : ""),
      summary: typeof item.summary === "string" && item.summary ? item.summary : (item.title || item.id),
      body: typeof item.body === "string" ? item.body : "",
      scope: asStringList(item.scope),
      presented: Boolean(item.presented),
      createdAt: typeof item.createdAt === "number" ? item.createdAt : 0,
    });
  }
  return out;
}

function normalizeDeliverable(value) {
  if (!value || typeof value !== "object" || typeof value.content !== "string") return null;
  return {
    content: value.content,
    summary: typeof value.summary === "string" ? value.summary : null,
    name: typeof value.name === "string" ? value.name : null,
    files: asStringList(value.files),
  };
}

function normalizeCards(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const card of raw) {
    if (!card || typeof card !== "object" || typeof card.id !== "string") continue;
    out.push({
      id: card.id,
      column: typeof card.column === "string" ? card.column : "todo",
      title: typeof card.title === "string" && card.title ? card.title : card.id,
      content: typeof card.content === "string" ? card.content : (typeof card.mission === "string" ? card.mission : ""),
      summary: typeof card.summary === "string" && card.summary ? card.summary : (card.title || card.id),
      estimatedMinutes: typeof card.estimatedMinutes === "number" ? card.estimatedMinutes : null,
      appraisal: card.appraisal ?? null,
      contextUsage: card.contextUsage ?? null,
      mission: typeof card.mission === "string" ? card.mission : "",
      guards: asStringList(card.guards),
      checks: asStringList(card.checks),
      scope: asStringList(card.scope),
      review: card.review === undefined ? true : Boolean(card.review),
      model: typeof card.model === "string" ? card.model : null,
      qaModel: typeof card.qaModel === "string" ? card.qaModel : null,
      note: typeof card.note === "string" ? card.note : null,
      gen: typeof card.gen === "number" ? card.gen : 0,
      epoch: typeof card.epoch === "number" ? card.epoch : 0,
      revisions: typeof card.revisions === "number" ? card.revisions : 0,
      lastFeedback: typeof card.lastFeedback === "string" ? card.lastFeedback : null,
      devopsReport: typeof card.devopsReport === "string" ? card.devopsReport : null,
      devopsDeliverable: normalizeDeliverable(card.devopsDeliverable),
      qaDeliverable: normalizeDeliverable(card.qaDeliverable),
      report: typeof card.report === "string" ? card.report : null,
      sourceTriageIds: asStringList(card.sourceTriageIds),
      createdAt: typeof card.createdAt === "number" ? card.createdAt : 0,
      updatedAt: typeof card.updatedAt === "number" ? card.updatedAt : 0,
    });
  }
  return out;
}

function computeCounts(triage, cards) {
  const counts = {
    triage: triage.length,
    todo: 0,
    inProgress: 0,
    inReview: 0,
    done: 0,
    yielded: 0,
    blocked: 0,
    cancelled: 0,
  };
  for (const card of cards) {
    if (card.column === "todo") counts.todo += 1;
    else if (card.column === "in-progress") counts.inProgress += 1;
    else if (card.column === "in-review") counts.inReview += 1;
    else if (card.column === "done") counts.done += 1;
    else if (card.column === "yielded") counts.yielded += 1;
    else if (card.column === "blocked") counts.blocked += 1;
    else if (card.column === "cancelled") counts.cancelled += 1;
  }
  return counts;
}

export function normalizeKanbanBoard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const triage = normalizeTriage(raw.triage);
  const cards = normalizeCards(raw.cards);
  const counts = computeCounts(triage, cards);
  const limitsRaw = raw.limits && typeof raw.limits === "object" ? raw.limits : {};
  const limits = {
    // Unbounded by default; persisted JSON round-trips Infinity as null.
    maxCards: typeof limitsRaw.maxCards === "number" ? limitsRaw.maxCards : Infinity,
    maxRevisions: typeof limitsRaw.maxRevisions === "number" ? limitsRaw.maxRevisions : Infinity,
    maxConcurrent: typeof limitsRaw.maxConcurrent === "number" ? limitsRaw.maxConcurrent : Infinity,
  };
  const active =
    counts.triage > 0 || counts.todo > 0 || counts.inProgress > 0 || counts.inReview > 0;
  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    revision: typeof raw.revision === "number" ? raw.revision : 0,
    limits,
    turnCardsEmitted: typeof raw.turnCardsEmitted === "number" ? raw.turnCardsEmitted : 0,
    enginePaused: Boolean(raw.enginePaused),
    globalPause: Boolean(raw.globalPause),
    pauseReason: typeof raw.pauseReason === "string" ? raw.pauseReason : null,
    runningCount: typeof raw.runningCount === "number" ? raw.runningCount : counts.inProgress + counts.inReview,
    active,
    counts,
    triage,
    cards,
  };
}
