// Official `.jsonl` custom-entry codec & crash/branch hydration for Herdchestra 3.
//
// Zero sidecar `.kanban/` directory:
//   - Every committed station state serializes as a `herdchestra3:state` entry in
//     OMP's official session `.jsonl`.
//   - `hydrateFromJournal({ branchEntries, allEntries })` restores the exact
//     whiteboard state at the tip of the active branch (supporting `/rewind` and
//     `/branch` natively), while taking the monotonic sequence floor (`F/T/A/W`)
//     across `allEntries` so sibling branches never collide entity IDs.
//   - Leftover `queued` / `running` Workers from an exited process recover safely
//     to `paused` (without auto-spawning before the user speaks).

import {
	ALL_WORKER_STATUSES,
	ASSUMPTION_KINDS,
	TODO_STATUSES,
	createInitialBoardState,
	normalizeLimits,
} from "./board-state.mjs";
import {
	cloneAssumption,
	cloneFact,
	cloneTodo,
	cloneWorker,
	failure,
	isNonEmptyString,
	isPlainObject,
	isSelfDispatchModel,
	normalizeModel,
	ok,
	parseEntityId,
	trimOrNull,
} from "./primitives.mjs";

export const JOURNAL_CUSTOM_TYPE = "herdchestra3:state";
export const BOARD_SCHEMA_VERSION = 4;

const TODO_STATUS_SET = new Set(TODO_STATUSES);
const ASSUMPTION_KIND_SET = new Set(ASSUMPTION_KINDS);
const WORKER_STATUS_SET = new Set(ALL_WORKER_STATUSES);

function nonNegInt(value, fallback = 0) {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function posSeq(value, fallback = 1) {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;
}

export function serializeJournalEntry(state) {
	return {
		version: BOARD_SCHEMA_VERSION,
		revision: state.revision,
		nextFactSeq: state.nextFactSeq,
		nextTodoSeq: state.nextTodoSeq,
		nextAssumptionSeq: state.nextAssumptionSeq,
		nextWorkerSeq: state.nextWorkerSeq,
		turnTodosCreated: state.turnTodosCreated,
		resurrectionsThisTurn: state.resurrectionsThisTurn,
		limits: {
			maxTodos: Number.isFinite(state.limits.maxTodos) ? state.limits.maxTodos : null,
			maxNudges: Number.isFinite(state.limits.maxNudges) ? state.limits.maxNudges : null,
			maxResurrections: Number.isFinite(state.limits.maxResurrections) ? state.limits.maxResurrections : null,
			maxConcurrent: Number.isFinite(state.limits.maxConcurrent) ? state.limits.maxConcurrent : null,
		},
		chinese: Boolean(state.chinese),
		enginePaused: Boolean(state.enginePaused),
		globalPause: Boolean(state.globalPause),
		pauseReason: state.pauseReason ?? null,
		facts: state.facts.map(cloneFact),
		todos: state.todos.map(cloneTodo),
		assumptions: state.assumptions.map(cloneAssumption),
		workers: state.workers.map(cloneWorker),
	};
}

function extractPayload(entry) {
	if (!isPlainObject(entry)) return null;
	if (entry.type === "custom" && entry.customType === JOURNAL_CUSTOM_TYPE && isPlainObject(entry.data)) {
		return entry.data;
	}
	if (entry.version === BOARD_SCHEMA_VERSION && Array.isArray(entry.todos)) {
		return entry;
	}
	return null;
}

export function scanSequenceFloor(entries = []) {
	const floor = { F: 0, T: 0, A: 0, W: 0 };
	const noteId = (raw) => {
		const parsed = parseEntityId(raw);
		if (parsed) floor[parsed.prefix] = Math.max(floor[parsed.prefix], parsed.seq);
	};
	for (const rawEntry of Array.isArray(entries) ? entries : []) {
		const data = extractPayload(rawEntry);
		if (!data) continue;
		if (Number.isInteger(data.nextFactSeq) && data.nextFactSeq >= 1) floor.F = Math.max(floor.F, data.nextFactSeq - 1);
		if (Number.isInteger(data.nextTodoSeq) && data.nextTodoSeq >= 1) floor.T = Math.max(floor.T, data.nextTodoSeq - 1);
		if (Number.isInteger(data.nextAssumptionSeq) && data.nextAssumptionSeq >= 1) floor.A = Math.max(floor.A, data.nextAssumptionSeq - 1);
		if (Number.isInteger(data.nextWorkerSeq) && data.nextWorkerSeq >= 1) floor.W = Math.max(floor.W, data.nextWorkerSeq - 1);
		for (const item of Array.isArray(data.facts) ? data.facts : []) noteId(item?.id);
		for (const item of Array.isArray(data.todos) ? data.todos : []) noteId(item?.id);
		for (const item of Array.isArray(data.assumptions) ? data.assumptions : []) noteId(item?.id);
		for (const item of Array.isArray(data.workers) ? data.workers : []) noteId(item?.id);
	}
	return floor;
}

export function deserializeBoardSnapshot(raw, { limitsOverride = null, now = 0, seqFloor = null } = {}) {
	const parsed = typeof raw === "string" ? (() => {
		try { return JSON.parse(raw); } catch { return null; }
	})() : raw;
	if (!isPlainObject(parsed)) {
		return failure("INVALID_BOARD", "Persisted state must be an object.");
	}
	if (parsed.version !== BOARD_SCHEMA_VERSION) {
		return failure("UNSUPPORTED_VERSION", `Unsupported state schema version ${String(parsed.version)} (expected ${BOARD_SCHEMA_VERSION}).`);
	}
	if (!Array.isArray(parsed.facts) || !Array.isArray(parsed.todos) || !Array.isArray(parsed.assumptions) || !Array.isArray(parsed.workers)) {
		return failure("INVALID_BOARD", "Persisted state requires facts, todos, assumptions, and workers arrays.");
	}

	const persistedLimits = isPlainObject(parsed.limits) ? parsed.limits : {};
	const limits = normalizeLimits(limitsOverride ? { ...persistedLimits, ...limitsOverride } : persistedLimits);
	const base = createInitialBoardState(limits);

	const facts = [];
	const seenFacts = new Set();
	for (let i = 0; i < parsed.facts.length; i += 1) {
		const f = parsed.facts[i];
		const id = parseEntityId(f?.id);
		if (!isPlainObject(f) || !id || id.prefix !== "F" || typeof f.value !== "string") {
			return failure("INVALID_BOARD", `Invalid fact at index ${i}.`);
		}
		if (seenFacts.has(id.id)) return failure("INVALID_BOARD", `Duplicate fact id "${id.id}".`);
		seenFacts.add(id.id);
		facts.push({
			id: id.id,
			value: f.value,
			presented: true,
			createdAt: nonNegInt(f.createdAt, now),
		});
	}

	const todos = [];
	const seenTodos = new Set();
	for (let i = 0; i < parsed.todos.length; i += 1) {
		const t = parsed.todos[i];
		const id = parseEntityId(t?.id);
		if (!isPlainObject(t) || !id || id.prefix !== "T" || !isNonEmptyString(t.value) || !TODO_STATUS_SET.has(t.status)) {
			return failure("INVALID_BOARD", `Invalid todo at index ${i}.`);
		}
		if (seenTodos.has(id.id)) return failure("INVALID_BOARD", `Duplicate todo id "${id.id}".`);
		seenTodos.add(id.id);
		const kind = t.kind === "derived" ? "derived" : "root";
		const key = kind === "derived"
			? (Array.isArray(t.key) ? t.key.filter((x) => typeof x === "string") : [])
			: (typeof t.key === "string" ? t.key : "");
		todos.push({
			id: id.id,
			kind,
			sourceFactId: kind === "root" ? trimOrNull(t.sourceFactId) : null,
			key,
			value: t.value,
			dependAll: Array.isArray(t.dependAll) ? t.dependAll.filter((x) => typeof x === "string") : [],
			status: t.status,
			note: trimOrNull(t.note),
			createdBy: trimOrNull(t.createdBy) ?? "steward",
			createdAt: nonNegInt(t.createdAt, now),
			updatedAt: nonNegInt(t.updatedAt, now),
		});
	}

	const assumptions = [];
	const seenAssumptions = new Set();
	for (let i = 0; i < parsed.assumptions.length; i += 1) {
		const a = parsed.assumptions[i];
		const id = parseEntityId(a?.id);
		if (!isPlainObject(a) || !id || id.prefix !== "A" || !ASSUMPTION_KIND_SET.has(a.kind) || typeof a.value !== "string") {
			return failure("INVALID_BOARD", `Invalid assumption at index ${i}.`);
		}
		if (seenAssumptions.has(id.id)) return failure("INVALID_BOARD", `Duplicate assumption id "${id.id}".`);
		seenAssumptions.add(id.id);
		assumptions.push({
			id: id.id,
			kind: a.kind,
			fromWorkerId: trimOrNull(a.fromWorkerId),
			key: Array.isArray(a.key) ? a.key.filter((x) => typeof x === "string") : [],
			value: a.value,
			ack: Boolean(a.ack),
			// Never auto-wake Steward on cold restore before the user speaks.
			presented: true,
			createdAt: nonNegInt(a.createdAt, now),
		});
	}

	const wasPaused = Boolean(parsed.enginePaused || parsed.globalPause);
	const workers = [];
	const seenWorkers = new Set();
	const recoveredWorkerIds = [];
	for (let i = 0; i < parsed.workers.length; i += 1) {
		const w = parsed.workers[i];
		const id = parseEntityId(w?.id);
		if (!isPlainObject(w) || !id || id.prefix !== "W" || !WORKER_STATUS_SET.has(w.status)) {
			return failure("INVALID_BOARD", `Invalid worker at index ${i}.`);
		}
		if (seenWorkers.has(id.id)) return failure("INVALID_BOARD", `Duplicate worker id "${id.id}".`);
		seenWorkers.add(id.id);
		const isSelf = Boolean(w.self) || isSelfDispatchModel(w.model);
		const isActive = w.status === "queued" || w.status === "running";
		const recoverToPaused = !isSelf && !wasPaused && isActive;
		const recoverToQueued = !isSelf && wasPaused && w.status === "running";
		const isOrphan = recoverToPaused || recoverToQueued;
		if (isOrphan) recoveredWorkerIds.push(id.id);
		const recoveredStatus = recoverToPaused ? "paused" : recoverToQueued ? "queued" : (isSelf && w.status === "queued" ? "running" : w.status);
		const dispatchToolCallId = trimOrNull(w.dispatchToolCallId);
		workers.push({
			id: id.id,
			...(w.ownerId ? { ownerId: w.ownerId } : {}),
			status: recoveredStatus,
			todos: Array.isArray(w.todos) ? w.todos.filter((x) => typeof x === "string") : [],
			model: isSelf ? "self" : normalizeModel(w.model),
			...(isSelf ? { self: true } : {}),
			...(dispatchToolCallId ? { dispatchToolCallId } : {}),
			epoch: nonNegInt(w.epoch, 0) + (isOrphan ? 1 : 0),
			resurrectCount: nonNegInt(w.resurrectCount, 0),
			...(isPlainObject(w.sessionRef) ? { sessionRef: { ...w.sessionRef } } : {}),
			...(isPlainObject(w.contextManifest) ? { contextManifest: { ...w.contextManifest } } : {}),
			...(isPlainObject(w.contextUsage) ? { contextUsage: { ...w.contextUsage } } : {}),
			createdAt: nonNegInt(w.createdAt, now),
			updatedAt: isOrphan ? now : nonNegInt(w.updatedAt, now),
			startedAt: typeof w.startedAt === "number" ? w.startedAt : null,
			finishedAt: recoverToPaused ? now : typeof w.finishedAt === "number" ? w.finishedAt : null,
		});
	}

	const floor = scanSequenceFloor([parsed]);
	const extFloor = seqFloor ?? { F: 0, T: 0, A: 0, W: 0 };

	const state = {
		...base,
		version: BOARD_SCHEMA_VERSION,
		revision: nonNegInt(parsed.revision, 0) + (recoveredWorkerIds.length > 0 ? 1 : 0),
		nextFactSeq: Math.max(posSeq(parsed.nextFactSeq, 1), floor.F + 1, nonNegInt(extFloor.F, 0) + 1),
		nextTodoSeq: Math.max(posSeq(parsed.nextTodoSeq, 1), floor.T + 1, nonNegInt(extFloor.T, 0) + 1),
		nextAssumptionSeq: Math.max(posSeq(parsed.nextAssumptionSeq, 1), floor.A + 1, nonNegInt(extFloor.A, 0) + 1),
		nextWorkerSeq: Math.max(posSeq(parsed.nextWorkerSeq, 1), floor.W + 1, nonNegInt(extFloor.W, 0) + 1),
		turnTodosCreated: nonNegInt(parsed.turnTodosCreated, 0),
		resurrectionsThisTurn: nonNegInt(parsed.resurrectionsThisTurn, 0),
		limits,
		chinese: typeof parsed.chinese === "boolean" ? parsed.chinese : true,
		enginePaused: Boolean(parsed.enginePaused),
		globalPause: Boolean(parsed.globalPause),
		pauseReason: trimOrNull(parsed.pauseReason),
		facts,
		todos,
		assumptions,
		workers,
		steward: {
			state: "IDLE",
			awaitingUser: false,
			wakeNudgeStreak: 0,
			wakeEpoch: 0,
		},
	};
	return ok({ state, recoveredWorkerIds });
}

/**
 * Rehydrate the active branch's latest persisted snapshot from `.jsonl` entries,
 * enforcing the global ID sequence floor across all branches (`allEntries`).
 */
export function hydrateFromJournal({ branchEntries = [], allEntries = [], limitsOverride = null, chineseOverride = null, now = 0 } = {}) {
	const seqFloor = scanSequenceFloor([...(Array.isArray(allEntries) ? allEntries : []), ...(Array.isArray(branchEntries) ? branchEntries : [])]);
	let latestPayload = null;
	const list = Array.isArray(branchEntries) ? branchEntries : [];
	for (let i = list.length - 1; i >= 0; i -= 1) {
		const payload = extractPayload(list[i]);
		if (payload) {
			latestPayload = payload;
			break;
		}
	}

	if (!latestPayload) {
		const fresh = createInitialBoardState(limitsOverride ?? {});
		const nextState = {
			...fresh,
			chinese: chineseOverride ?? fresh.chinese,
			nextFactSeq: Math.max(1, seqFloor.F + 1),
			nextTodoSeq: Math.max(1, seqFloor.T + 1),
			nextAssumptionSeq: Math.max(1, seqFloor.A + 1),
			nextWorkerSeq: Math.max(1, seqFloor.W + 1),
		};
		return ok({ restored: false, recoveredWorkerIds: [], state: nextState });
	}

	const res = deserializeBoardSnapshot(latestPayload, { limitsOverride, now, seqFloor });
	if (!res.ok) return res;
	return ok({
		restored: true,
		recoveredWorkerIds: res.recoveredWorkerIds,
		state: {
			...res.state,
			chinese: chineseOverride ?? res.state.chinese,
		},
	});
}
