// Pure state transitions for Herdchestra 3's F / T / A / W algebra.
//
// Entities:
//   - F-xxx (Fact): immutable user input created via input hook.
//   - T-xxx (Todo): shared Dual-DAG node (key, value, depend, status, note).
//   - A-xxx (Assumption): Worker task completion output, mid-run side finding, or abnormal exit receipt.
//   - W-xxx (Worker): execution slot carrying an array of Todo IDs & warm session checkpoint.

import { computeFactCoverage } from "./fact-coverage.mjs";
import {
	activeWorkerTodoSet,
	buildEntityIndex,
	computeClosure,
	hasDependCycle,
	hasKeyCycle,
	unfinishedDepends,
} from "./todo-dag.mjs";
import {
	cloneAssumption,
	cloneFact,
	cloneTodo,
	cloneWorker,
	failure,
	formatId,
	isNonEmptyString,
	isPlainObject,
	isSelfDispatchModel,
	isSelfWorker,
	normalizeModel,
	ok,
	parseDraftToken,
	parseEntityId,
	parseRefTokens,
	summarizeTitle,
	trimOrNull,
} from "./primitives.mjs";
import { renderEntityYaml } from "./yaml-view.mjs";

export const TODO_STATUSES = Object.freeze(["pending", "done", "blocked"]);
export const ASSUMPTION_KINDS = Object.freeze(["side", "complete", "pause", "drop", "abnormal", "blocker"]);
export const ACTIVE_WORKER_STATUSES = Object.freeze(["queued", "running"]);
export const TERMINAL_WORKER_STATUSES = Object.freeze(["completed", "paused", "dropped", "blocked", "cancelled"]);
export const ALL_WORKER_STATUSES = Object.freeze([...ACTIVE_WORKER_STATUSES, ...TERMINAL_WORKER_STATUSES]);

const TODO_STATUS_SET = new Set(TODO_STATUSES);

export const DEFAULT_LIMITS = Object.freeze({
	maxTodos: Infinity,
	maxNudges: Infinity,
	maxResurrections: Infinity,
	maxConcurrent: Infinity,
});

function limitValue(value, fallback) {
	if (value === Infinity) return Infinity;
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const n = Math.trunc(value);
	return n >= 1 ? n : fallback;
}

export function normalizeLimits(raw = {}) {
	const src = isPlainObject(raw) ? raw : {};
	return Object.freeze({
		maxTodos: limitValue(src.maxTodos ?? src.maxCards, DEFAULT_LIMITS.maxTodos),
		maxNudges: limitValue(src.maxNudges, DEFAULT_LIMITS.maxNudges),
		maxResurrections: limitValue(src.maxResurrections, DEFAULT_LIMITS.maxResurrections),
		maxConcurrent: limitValue(src.maxConcurrent, DEFAULT_LIMITS.maxConcurrent),
	});
}

export function createInitialBoardState(limits = {}) {
	return {
		version: 4,
		revision: 0,
		nextFactSeq: 1,
		nextTodoSeq: 1,
		nextAssumptionSeq: 1,
		nextWorkerSeq: 1,
		turnTodosCreated: 0,
		resurrectionsThisTurn: 0,
		limits: normalizeLimits(limits),
		chinese: true,
		enginePaused: false,
		globalPause: false,
		pauseReason: null,
		facts: [],
		todos: [],
		assumptions: [],
		workers: [],
		steward: {
			state: "IDLE",
			awaitingUser: false,
			wakeNudgeStreak: 0,
			wakeEpoch: 0,
		},
	};
}

export function beginUserTurn(state) {
	if (
		state.turnTodosCreated === 0 &&
		state.resurrectionsThisTurn === 0 &&
		!state.steward.awaitingUser &&
		state.steward.wakeNudgeStreak === 0
	) {
		return ok({ changed: false, nextState: state });
	}
	return ok({
		changed: true,
		nextState: {
			...state,
			revision: state.revision + 1,
			turnTodosCreated: 0,
			resurrectionsThisTurn: 0,
			steward: {
				...state.steward,
				awaitingUser: false,
				wakeNudgeStreak: 0,
			},
		},
	});
}

export function appendUserFact(state, { text, now }) {
	if (typeof text !== "string" || text.trim().length === 0) {
		return failure("EMPTY_FACT", "User Fact text must be non-empty.");
	}
	const fact = {
		id: formatId("F", state.nextFactSeq),
		value: text,
		presented: true,
		createdAt: now,
	};
	const clearUserAbortPause =
		state.globalPause && !state.workers.some((w) => w.status === "queued" || w.status === "running");
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextFactSeq: state.nextFactSeq + 1,
		turnTodosCreated: 0,
		resurrectionsThisTurn: 0,
		...(clearUserAbortPause ? { globalPause: false, pauseReason: null } : {}),
		facts: [...state.facts, fact],
		steward: {
			...state.steward,
			awaitingUser: false,
			wakeNudgeStreak: 0,
		},
	};
	return ok({ fact: cloneFact(fact), nextState });
}

export function readEntityOrField(state, parsedUri) {
	if (parsedUri.kind === "draft") {
		return failure("DRAFT_UNCOMMITTED", `Draft "${parsedUri.draftKey}" has not been committed yet; write both /key and /value first.`);
	}
	const { prefix, entityId, field } = parsedUri;
	if (prefix === "F") {
		const fact = state.facts.find((f) => f.id === entityId);
		if (!fact) return failure("NOT_FOUND", `Fact "${entityId}" does not exist.`);
		const cov = computeFactCoverage(fact, state.todos);
		if (field === null) return ok({ entityId, text: renderEntityYaml(fact, state) });
		if (field === "value") return ok({ entityId, text: fact.value });
		if (field === "status") return ok({ entityId, text: cov.status });
		if (field === "uncovered") return ok({ entityId, text: cov.uncoveredSnippets.join("\n") });
	}
	if (prefix === "T") {
		const todo = state.todos.find((t) => t.id === entityId);
		if (!todo) return failure("NOT_FOUND", `Todo "${entityId}" does not exist.`);
		if (field === null) return ok({ entityId, text: renderEntityYaml(todo, state) });
		if (field === "key") {
			return ok({ entityId, text: Array.isArray(todo.key) ? todo.key.join("\n") : todo.key });
		}
		if (field === "value") return ok({ entityId, text: todo.value });
		if (field === "depend") {
			const todoById = new Map(state.todos.map((t) => [t.id, t]));
			return ok({ entityId, text: unfinishedDepends(todo, todoById).join("\n") });
		}
		if (field === "status") return ok({ entityId, text: todo.status });
		if (field === "note") return ok({ entityId, text: todo.note ?? "" });
		if (field === "source") return ok({ entityId, text: todo.sourceFactId ?? "" });
	}
	if (prefix === "A") {
		const assumption = state.assumptions.find((a) => a.id === entityId);
		if (!assumption) return failure("NOT_FOUND", `Assumption "${entityId}" does not exist.`);
		if (field === null) return ok({ entityId, text: renderEntityYaml(assumption, state) });
		if (field === "key") return ok({ entityId, text: assumption.key.join("\n") });
		if (field === "value") return ok({ entityId, text: assumption.value });
		if (field === "kind") return ok({ entityId, text: assumption.kind });
		if (field === "from") return ok({ entityId, text: assumption.fromWorkerId ?? "" });
		if (field === "status") return ok({ entityId, text: assumption.ack ? "ack" : "open" });
	}
	return failure("NOT_FOUND", `Entity "${entityId}" not found.`);
}

/**
 * Resolve a Todo's `/key` + optional `/source` against `state` and optional draft map.
 * Returns:
 *   - `{ status: "pending_draft", waitingOn }` when referencing a staged uncommitted draft
 *   - `{ status: "ok", kind: "root" | "derived", sourceFactId, key }`
 *   - `{ status: "error", error }`
 */
export function resolveTodoKeySpec(state, rawKey, rawSource = null, draftEnv = null) {
	if (typeof rawKey !== "string" || rawKey.length === 0) {
		return { status: "error", error: failure("EMPTY_KEY", "Todo /key must be non-empty.") };
	}

	const sourceTrimmed = trimOrNull(rawSource);
	if (sourceTrimmed) {
		const parsedSource = parseEntityId(sourceTrimmed, "F");
		if (!parsedSource || parsedSource.prefix !== "F") {
			return { status: "error", error: failure("INVALID_SOURCE", `Todo /source must name a Fact ID (F-xxx), got "${sourceTrimmed}".`) };
		}
		const fact = state.facts.find((f) => f.id === parsedSource.id);
		if (!fact) {
			return { status: "error", error: failure("FACT_NOT_FOUND", `Fact "${parsedSource.id}" does not exist.`) };
		}
		if (!fact.value.includes(rawKey)) {
			return {
				status: "error",
				error: failure("VERBATIM_MISMATCH", `Root Todo /key is not an exact verbatim substring of ${fact.id}.`),
			};
		}
		return { status: "ok", kind: "root", sourceFactId: fact.id, key: rawKey };
	}

	// Check if rawKey parses cleanly as a list of entity/draft references.
	const index = buildEntityIndex(state);
	const parsedRefs = parseRefTokens(rawKey, {
		defaultPrefix: "T",
		allowDraft: true,
		allowedPrefixes: ["F", "T", "A"],
	});
	if (parsedRefs.ok && parsedRefs.ids.length > 0) {
		const remapped = [];
		const waitingOn = [];
		let allRecognized = true;
		for (const token of parsedRefs.ids) {
			if (parseDraftToken(token)) {
				const committedId = draftEnv?.committed?.get(token);
				if (committedId) {
					if (!remapped.includes(committedId)) remapped.push(committedId);
				} else {
					waitingOn.push(token);
				}
			} else if (index.has(token)) {
				if (!remapped.includes(token)) remapped.push(token);
			} else {
				allRecognized = false;
				break;
			}
		}
		if (allRecognized) {
			if (waitingOn.length > 0) {
				return { status: "pending_draft", waitingOn };
			}
			return { status: "ok", kind: "derived", sourceFactId: null, key: remapped };
		}
	}

	// Otherwise match as an exact verbatim substring against Facts (prefer uncovered facts newest-first).
	const orderedFacts = [...state.facts].reverse();
	const uncoveredFirst = [
		...orderedFacts.filter((f) => !computeFactCoverage(f, state.todos).covered),
		...orderedFacts.filter((f) => computeFactCoverage(f, state.todos).covered),
	];
	const matchedFact = uncoveredFirst.find((f) => f.value.includes(rawKey));
	if (matchedFact) {
		return { status: "ok", kind: "root", sourceFactId: matchedFact.id, key: rawKey };
	}

	return {
		status: "error",
		error: failure(
			"INVALID_TODO_KEY",
			"Todo /key must be either an exact verbatim substring of a user Fact (F-xxx) or a valid list of upstream IDs (F-xxx, T-xxx, A-xxx).",
		),
	};
}

export function resolveTodoDependSpec(state, rawDepend, draftEnv = null) {
	if (rawDepend === undefined || rawDepend === null || String(rawDepend).trim() === "") {
		return { status: "ok", dependAll: [] };
	}
	const parsed = parseRefTokens(rawDepend, {
		defaultPrefix: "T",
		allowDraft: true,
		allowedPrefixes: ["T"],
	});
	if (!parsed.ok) return { status: "error", error: parsed };

	const todoById = new Map(state.todos.map((t) => [t.id, t]));
	const dependAll = [];
	const waitingOn = [];
	for (const token of parsed.ids) {
		if (parseDraftToken(token)) {
			const committedId = draftEnv?.committed?.get(token);
			if (committedId) {
				if (!dependAll.includes(committedId)) dependAll.push(committedId);
			} else {
				waitingOn.push(token);
			}
		} else if (todoById.has(token)) {
			if (!dependAll.includes(token)) dependAll.push(token);
		} else {
			return { status: "error", error: failure("DEPEND_NOT_FOUND", `Dependency Todo "${token}" does not exist.`) };
		}
	}
	if (waitingOn.length > 0) return { status: "pending_draft", waitingOn };
	return { status: "ok", dependAll };
}

export function createTodoEntity(state, { kind, sourceFactId, key, value, dependAll = [], note = null, createdBy = "steward", now }) {
	const cleanValue = typeof value === "string" && value.trim().length > 0 ? value : null;
	if (!cleanValue) return failure("EMPTY_VALUE", "Todo /value (acceptance criterion) must be non-empty.");
	if (state.turnTodosCreated + 1 > state.limits.maxTodos) {
		return failure("TODO_LIMIT_EXCEEDED", `Creating another Todo exceeds maxTodos (${state.limits.maxTodos}).`);
	}

	const newId = formatId("T", state.nextTodoSeq);
	if (kind === "derived" && hasKeyCycle(newId, key, state.todos, state.assumptions)) {
		return failure("CYCLE_DETECTED", `Justification /key on ${newId} creates a cycle.`);
	}
	if (hasDependCycle(newId, dependAll, state.todos)) {
		return failure("CYCLE_DETECTED", `Dependency /depend on ${newId} creates a cycle.`);
	}

	const todo = {
		id: newId,
		kind,
		sourceFactId: kind === "root" ? sourceFactId : null,
		key: kind === "root" ? key : [...key],
		value: cleanValue,
		dependAll: [...dependAll],
		status: "pending",
		note: trimOrNull(note),
		createdBy,
		createdAt: now,
		updatedAt: now,
	};
	const citedAssumptions =
		createdBy === "steward" && kind === "derived"
			? new Set(key.filter((id) => id.startsWith("A-")))
			: null;
	const nextAssumptions =
		citedAssumptions && citedAssumptions.size > 0
			? state.assumptions.map((a) => (citedAssumptions.has(a.id) && !a.ack ? { ...a, ack: true, presented: true } : a))
			: state.assumptions;
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextTodoSeq: state.nextTodoSeq + 1,
		turnTodosCreated: state.turnTodosCreated + 1,
		todos: [...state.todos, todo],
		assumptions: nextAssumptions,
		steward: {
			...state.steward,
			wakeNudgeStreak: 0,
		},
	};
	return ok({ todo: cloneTodo(todo), nextState });
}

export function mutateEntityField(state, { entityId, prefix, field, value, now, draftEnv = null }) {
	if (prefix === "A") {
		const idx = state.assumptions.findIndex((a) => a.id === entityId);
		if (idx === -1) return failure("NOT_FOUND", `Assumption "${entityId}" does not exist.`);
		const norm = String(value ?? "").trim().toLowerCase();
		if (norm !== "ack" && norm !== "open") {
			return failure("INVALID_STATUS", 'Assumption /status must be "ack" or "open".');
		}
		const target = state.assumptions[idx];
		const ack = norm === "ack";
		if (target.ack === ack) return ok({ changed: false, entity: cloneAssumption(target), nextState: state });
		const updated = { ...target, ack, presented: true };
		const nextAssumptions = state.assumptions.slice();
		nextAssumptions[idx] = updated;
		return ok({
			changed: true,
			entity: cloneAssumption(updated),
			nextState: {
				...state,
				revision: state.revision + 1,
				assumptions: nextAssumptions,
			},
		});
	}

	// T-xxx
	const idx = state.todos.findIndex((t) => t.id === entityId);
	if (idx === -1) return failure("NOT_FOUND", `Todo "${entityId}" does not exist.`);
	const current = state.todos[idx];
	let updated = { ...current, updatedAt: now };

	if (field === "value") {
		if (typeof value !== "string" || value.trim().length === 0) {
			return failure("EMPTY_VALUE", "Todo /value must be non-empty.");
		}
		updated.value = value;
	} else if (field === "note") {
		updated.note = trimOrNull(String(value ?? ""));
	} else if (field === "status") {
		const status = String(value ?? "").trim().toLowerCase();
		if (!TODO_STATUS_SET.has(status)) {
			return failure("INVALID_STATUS", `Todo /status must be one of [${TODO_STATUSES.join(", ")}].`);
		}
		if (status === "done") {
			const hasDispatchedWorker = state.workers.some((w) => w.todos.includes(entityId));
			if (!hasDispatchedWorker) {
				return failure(
					"DISPATCH_REQUIRED",
					`Cannot mark Todo "${entityId}" done before dispatching it. Explicitly call todo_dispatch({ todos: ["${entityId}"], model: "self" }) (or dispatch a Worker) first.`,
				);
			}
		}
		updated.status = status;
	} else if (field === "source") {
		const keyText = Array.isArray(current.key) ? current.key.join(", ") : current.key;
		const keySpec = resolveTodoKeySpec(state, keyText, String(value ?? ""), draftEnv);
		if (keySpec.status !== "ok") return keySpec.error ?? failure("PENDING_DRAFT", "Cannot set /source to an uncommitted draft.");
		updated.kind = keySpec.kind;
		updated.sourceFactId = keySpec.sourceFactId;
		updated.key = keySpec.key;
	} else if (field === "key") {
		const keySpec = resolveTodoKeySpec(state, String(value ?? ""), current.sourceFactId, draftEnv);
		if (keySpec.status !== "ok") {
			// Also retry without sticky sourceFactId if switching from root to derived.
			const retry = current.sourceFactId ? resolveTodoKeySpec(state, String(value ?? ""), null, draftEnv) : keySpec;
			if (retry.status !== "ok") return retry.error ?? failure("PENDING_DRAFT", "Cannot reference an uncommitted draft in /key.");
			updated.kind = retry.kind;
			updated.sourceFactId = retry.sourceFactId;
			updated.key = retry.key;
		} else {
			updated.kind = keySpec.kind;
			updated.sourceFactId = keySpec.sourceFactId;
			updated.key = keySpec.key;
		}
		const trialTodos = state.todos.map((t, i) => (i === idx ? updated : t));
		if (updated.kind === "derived" && hasKeyCycle(entityId, updated.key, trialTodos, state.assumptions)) {
			return failure("CYCLE_DETECTED", `Updating /key on ${entityId} creates a justification cycle.`);
		}
	} else if (field === "depend") {
		const depSpec = resolveTodoDependSpec(state, value, draftEnv);
		if (depSpec.status !== "ok") return depSpec.error ?? failure("PENDING_DRAFT", "Cannot depend on an uncommitted draft.");
		if (depSpec.dependAll.includes(entityId)) {
			return failure("CYCLE_DETECTED", `Todo ${entityId} cannot depend on itself.`);
		}
		const trialTodos = state.todos.map((t, i) => (i === idx ? { ...updated, dependAll: depSpec.dependAll } : t));
		if (hasDependCycle(entityId, depSpec.dependAll, trialTodos)) {
			return failure("CYCLE_DETECTED", `Updating /depend on ${entityId} creates a dependency cycle.`);
		}
		updated.dependAll = depSpec.dependAll;
	} else {
		return failure("INVALID_FIELD", `Unsupported field "${field}" on ${entityId}.`);
	}

	const nextTodos = state.todos.slice();
	nextTodos[idx] = updated;
	const isTerminalStatus = field === "status" && (updated.status === "done" || updated.status === "blocked");
	const nextAssumptions = isTerminalStatus
		? ackResolvedAssumptionsForTodos(state.assumptions, nextTodos, entityId)
		: state.assumptions;
	const { nextWorkers, completedSelfWorkers } = isTerminalStatus
		? completeSettledSelfWorkers(state.workers, nextTodos, entityId, now)
		: { nextWorkers: state.workers, completedSelfWorkers: [] };
	return ok({
		changed: true,
		entity: cloneTodo(updated),
		completedSelfWorkers,
		nextState: {
			...state,
			revision: state.revision + 1,
			todos: nextTodos,
			workers: nextWorkers,
			assumptions: nextAssumptions,
			steward: {
				...state.steward,
				wakeNudgeStreak: 0,
			},
		},
	});
}

function completeSettledSelfWorkers(workers, todos, touchedTodoId, now) {
	const todoById = new Map(todos.map((t) => [t.id, t]));
	let nextWorkers = workers;
	const completedSelfWorkers = [];
	for (let i = 0; i < workers.length; i += 1) {
		const w = workers[i];
		if (!isSelfWorker(w) || (w.status !== "running" && w.status !== "queued")) continue;
		if (touchedTodoId && !w.todos.includes(touchedTodoId)) continue;
		const targetTodos = w.todos.filter((id) => id.startsWith("T-"));
		if (targetTodos.length === 0) continue;
		const allTerminal = targetTodos.every((id) => {
			const s = todoById.get(id)?.status;
			return s === "done" || s === "blocked";
		});
		if (!allTerminal) continue;
		const updatedWorker = {
			...w,
			status: "completed",
			epoch: w.epoch + 1,
			updatedAt: now,
			finishedAt: now,
		};
		if (nextWorkers === workers) nextWorkers = workers.slice();
		nextWorkers[i] = updatedWorker;
		completedSelfWorkers.push(cloneWorker(updatedWorker));
	}
	return { nextWorkers, completedSelfWorkers };
}

function ackResolvedAssumptionsForTodos(assumptions, todos, touchedTodoId = null) {
	const todoById = new Map(todos.map((t) => [t.id, t]));
	let changed = false;
	const next = assumptions.map((a) => {
		if (a.ack || !a.presented) return a;
		if (touchedTodoId && !a.key.includes(touchedTodoId)) return a;
		const linkedTodos = a.key.filter((id) => id.startsWith("T-"));
		if (linkedTodos.length === 0) return a;
		const allTerminal = linkedTodos.every((id) => {
			const s = todoById.get(id)?.status;
			return s === "done" || s === "blocked";
		});
		if (!allTerminal) return a;
		changed = true;
		return { ...a, ack: true };
	});
	return changed ? next : assumptions;
}

function ackDispatchedAssumptions(assumptions, dispatchedIds) {
	const idSet = new Set(dispatchedIds);
	let changed = false;
	const next = assumptions.map((a) => {
		if (a.ack) return a;
		if (idSet.has(a.id)) {
			changed = true;
			return { ...a, ack: true, presented: true };
		}
		if (a.presented && a.kind === "abnormal" && a.key.some((id) => idSet.has(id))) {
			changed = true;
			return { ...a, ack: true };
		}
		return a;
	});
	return changed ? next : assumptions;
}

function validateWorkerTodosBatch(state, rawTodos, { excludeWorkerId = null } = {}) {
	const parsed = parseRefTokens(rawTodos, {
		defaultPrefix: "T",
		allowDraft: false,
		allowedPrefixes: ["F", "T", "A"],
	});
	if (!parsed.ok) return parsed;
	if (parsed.ids.length === 0) {
		return failure("EMPTY_TODOS", "todos array must contain at least one Todo ID (T-xxx).");
	}
	const closure = computeClosure(state, parsed.ids);
	if (!closure.ok) return closure;

	const todoById = new Map(state.todos.map((t) => [t.id, t]));
	const claimed = activeWorkerTodoSet(
		excludeWorkerId ? state.workers.filter((w) => w.id !== excludeWorkerId) : state.workers,
	);
	const batchSet = new Set(parsed.ids);
	const targetTodos = parsed.ids.filter((id) => id.startsWith("T-"));
	if (targetTodos.length === 0) {
		return failure("NO_TODO_TARGET", "todos array must include at least one T-xxx item to execute.");
	}
	for (const todoId of targetTodos) {
		const todo = todoById.get(todoId);
		if (!todo) return failure("ENTITY_NOT_FOUND", `Todo "${todoId}" does not exist.`);
		if (todo.status === "done") {
			return failure("ALREADY_DONE", `Todo "${todoId}" is already marked done.`);
		}
		if (claimed.has(todoId)) {
			return failure("TODO_BUSY", `Todo "${todoId}" is already assigned to another active Worker.`);
		}
		const blocking = unfinishedDepends(todo, todoById).filter((depId) => !batchSet.has(depId));
		if (blocking.length > 0) {
			return failure(
				"UNMET_DEPENDENCIES",
				`Todo "${todoId}" has unfinished dependencies outside this dispatch batch: [${blocking.join(", ")}].`,
				{ todoId, blocking },
			);
		}
	}
	return ok({ ids: parsed.ids });
}

export function dispatchWorker(state, { todos, model = null, self = false, toolCallId = null, ownerId = null, now }) {
	if (model != null && typeof model !== "string") {
		return failure("INVALID_MODEL", "model must be a string.");
	}
	const validated = validateWorkerTodosBatch(state, todos);
	if (!validated.ok) return validated;

	const isSelf = Boolean(self) || isSelfDispatchModel(model);
	const cleanToolCallId = trimOrNull(toolCallId);
	const worker = {
		id: formatId("W", state.nextWorkerSeq),
		...(ownerId ? { ownerId } : {}),
		status: isSelf ? "running" : "queued",
		todos: validated.ids,
		model: isSelf ? "self" : normalizeModel(model),
		...(isSelf ? { self: true } : {}),
		...(cleanToolCallId ? { dispatchToolCallId: cleanToolCallId } : {}),
		epoch: isSelf ? 1 : 0,
		resurrectCount: 0,
		createdAt: now,
		updatedAt: now,
		startedAt: isSelf ? now : null,
		finishedAt: null,
	};
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextWorkerSeq: state.nextWorkerSeq + 1,
		workers: [...state.workers, worker],
		assumptions: ackDispatchedAssumptions(state.assumptions, validated.ids),
		steward: {
			...state.steward,
			wakeNudgeStreak: 0,
		},
	};
	return ok({ worker: cloneWorker(worker), nextState });
}

export function resurrectWorker(state, { id, todos, model = undefined, self = undefined, toolCallId = null, hasSlot = false, now }) {
	const parsedId = parseEntityId(id, "W");
	if (!parsedId || parsedId.prefix !== "W") {
		return failure("INVALID_WORKER_ID", `todo_resurrect requires a Worker ID (W-xxx), got "${String(id)}".`);
	}
	const idx = state.workers.findIndex((w) => w.id === parsedId.id);
	if (idx === -1) {
		return failure("WORKER_NOT_FOUND", `Worker "${parsedId.id}" does not exist.`);
	}
	if (state.resurrectionsThisTurn >= state.limits.maxResurrections) {
		return failure("RESURRECTION_LIMIT_EXCEEDED", `Resurrection budget exhausted (${state.limits.maxResurrections} per user turn).`);
	}
	if (model !== undefined && model !== null && typeof model !== "string") {
		return failure("INVALID_MODEL", "model must be a string.");
	}
	const current = state.workers[idx];
	const nextTodosInput = todos !== undefined ? todos : current.todos;
	const validated = validateWorkerTodosBatch(state, nextTodosInput, { excludeWorkerId: current.id });
	if (!validated.ok) return validated;

	const nextModel = self === true ? "self" : model === undefined ? current.model : normalizeModel(model);
	const isSelf =
		self === true ||
		(self !== false && (isSelfDispatchModel(nextModel) || (model === undefined && isSelfWorker(current))));
	const targetStatus = isSelf ? "running" : "queued";
	const cleanToolCallId = trimOrNull(toolCallId);

	const unchanged =
		current.status === targetStatus &&
		Boolean(current.self) === isSelf &&
		!hasSlot &&
		JSON.stringify(current.todos) === JSON.stringify(validated.ids) &&
		nextModel === current.model;
	if (unchanged) {
		return ok({ worker: cloneWorker(current), unchanged: true, nextState: state });
	}

	const updated = {
		...current,
		status: targetStatus,
		todos: validated.ids,
		model: isSelf ? "self" : nextModel,
		...(isSelf ? { self: true } : {}),
		...(cleanToolCallId ? { dispatchToolCallId: cleanToolCallId } : {}),
		epoch: current.epoch + 1,
		resurrectCount: (current.resurrectCount ?? 0) + 1,
		...(isSelf ? { startedAt: current.startedAt ?? now } : { pendingResume: { kind: "resurrection", at: now } }),
		updatedAt: now,
		finishedAt: null,
	};
	if (!isSelf) delete updated.self;
	else delete updated.pendingResume;
	const nextWorkers = state.workers.slice();
	nextWorkers[idx] = updated;
	return ok({
		worker: cloneWorker(updated),
		unchanged: false,
		nextState: {
			...state,
			revision: state.revision + 1,
			resurrectionsThisTurn: state.resurrectionsThisTurn + 1,
			workers: nextWorkers,
			assumptions: ackDispatchedAssumptions(state.assumptions, validated.ids),
			steward: {
				...state.steward,
				awaitingUser: false,
				wakeNudgeStreak: 0,
			},
		},
	});
}

export function cancelWorkerOrTodo(state, { id, reason = null, now }) {
	const parsed = parseEntityId(id, "W");
	if (!parsed) return failure("INVALID_ID", "todo_cancel requires a valid W-xxx (or T-xxx) ID.");

	if (parsed.prefix === "T") {
		const activeOwner = state.workers.find(
			(w) => (w.status === "queued" || w.status === "running") && w.todos.includes(parsed.id),
		);
		if (activeOwner) {
			return cancelWorkerOrTodo(state, { id: activeOwner.id, reason, now });
		}
		const tIdx = state.todos.findIndex((t) => t.id === parsed.id);
		if (tIdx === -1) return failure("NOT_FOUND", `Todo "${parsed.id}" does not exist.`);
		const todo = state.todos[tIdx];
		if (todo.status === "done") return failure("ALREADY_DONE", `Todo "${parsed.id}" is already done.`);
		const updatedTodo = { ...todo, status: "blocked", note: trimOrNull(reason) ?? todo.note, updatedAt: now };
		const nextTodos = state.todos.slice();
		nextTodos[tIdx] = updatedTodo;
		const nextAssumptions = ackResolvedAssumptionsForTodos(state.assumptions, nextTodos, parsed.id);
		return ok({
			cancelledWorker: null,
			blockedTodo: cloneTodo(updatedTodo),
			wasRunning: false,
			nextState: { ...state, revision: state.revision + 1, todos: nextTodos, assumptions: nextAssumptions },
		});
	}

	if (parsed.prefix !== "W") {
		return failure("INVALID_ID", `Cannot cancel "${parsed.id}"; pass a Worker ID (W-xxx).`);
	}
	const idx = state.workers.findIndex((w) => w.id === parsed.id);
	if (idx === -1) return failure("WORKER_NOT_FOUND", `Worker "${parsed.id}" does not exist.`);
	const worker = state.workers[idx];
	if (worker.status !== "queued" && worker.status !== "running") {
		return failure("ALREADY_TERMINAL", `Worker "${worker.id}" is already in "${worker.status}".`);
	}
	const wasRunning = worker.status === "running";
	const updated = {
		...worker,
		status: "cancelled",
		cancelReason: trimOrNull(reason) ?? "Cancelled by Steward.",
		epoch: worker.epoch + 1,
		updatedAt: now,
		finishedAt: now,
	};
	delete updated.pendingResume;
	const nextWorkers = state.workers.slice();
	nextWorkers[idx] = updated;
	return ok({
		cancelledWorker: cloneWorker(updated),
		blockedTodo: null,
		wasRunning,
		nextState: {
			...state,
			revision: state.revision + 1,
			workers: nextWorkers,
		},
	});
}

export function ackAssumptions(state, { todos }) {
	const parsed = parseRefTokens(todos, {
		defaultPrefix: "A",
		allowDraft: false,
		allowedPrefixes: ["A"],
	});
	if (!parsed.ok) return parsed;
	if (parsed.ids.length === 0) {
		return failure("EMPTY_ACK", "todo_ack requires at least one Assumption ID (A-xxx).");
	}
	const byId = new Map(state.assumptions.map((a) => [a.id, a]));
	for (const id of parsed.ids) {
		if (!byId.has(id)) return failure("NOT_FOUND", `Assumption "${id}" does not exist.`);
	}
	const targetSet = new Set(parsed.ids);
	let changed = false;
	const nextAssumptions = state.assumptions.map((a) => {
		if (!targetSet.has(a.id) || a.ack) return a;
		changed = true;
		return { ...a, ack: true, presented: true };
	});
	const nextState = changed
		? {
				...state,
				revision: state.revision + 1,
				assumptions: nextAssumptions,
				steward: { ...state.steward, wakeNudgeStreak: 0 },
			}
		: state;
	return ok({ acked: parsed.ids, changed, nextState });
}

export function enqueueSideAssumption(state, { workerId, epoch, todos, body, now }) {
	const idx = state.workers.findIndex((w) => w.id === workerId);
	if (idx === -1) return failure("WORKER_NOT_FOUND", `Worker "${workerId}" does not exist.`);
	const worker = state.workers[idx];
	if (worker.epoch !== epoch) {
		return failure("WORKER_STALE", `Worker "${workerId}" epoch mismatch (expected ${worker.epoch}, got ${epoch}).`);
	}
	if (worker.status !== "running") {
		return failure("INVALID_STATE", `Worker "${workerId}" is "${worker.status}", expected "running".`);
	}
	const cleanBody = trimOrNull(body);
	if (!cleanBody) {
		return failure("EMPTY_SIDE", "todo_side requires a non-empty factual body.");
	}
	const rawRefs = todos === undefined || (Array.isArray(todos) && todos.length === 0) ? worker.todos : todos;
	const parsedRefs = parseRefTokens(rawRefs, {
		defaultPrefix: "T",
		allowDraft: false,
		allowedPrefixes: ["F", "T", "A"],
	});
	if (!parsedRefs.ok) return parsedRefs;
	const closure = computeClosure(state, parsedRefs.ids);
	if (!closure.ok) return closure;

	const assumption = {
		id: formatId("A", state.nextAssumptionSeq),
		kind: "side",
		fromWorkerId: worker.id,
		key: parsedRefs.ids,
		value: cleanBody,
		ack: false,
		presented: false,
		createdAt: now,
	};
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextAssumptionSeq: state.nextAssumptionSeq + 1,
		assumptions: [...state.assumptions, assumption],
		steward: {
			...state.steward,
			awaitingUser: false,
		},
	};
	return ok({ assumption: cloneAssumption(assumption), nextState });
}

export function reconcileWorkerExit(state, { workerId, epoch, sideCoveredIds = [], outcome, now }) {
	const idx = state.workers.findIndex((w) => w.id === workerId);
	if (idx === -1) return ok({ stale: true, worker: null, assumption: null, nextState: state });
	const worker = state.workers[idx];
	if (worker.epoch !== epoch || worker.status !== "running") {
		return ok({ stale: true, worker: cloneWorker(worker), assumption: null, nextState: state });
	}
	const errorText = trimOrNull(outcome?.error);
	const outputText = trimOrNull(outcome?.text);
	const succeeded = Boolean(outcome?.ok) && !outcome?.aborted && !errorText;

	const updatedWorker = {
		...worker,
		status: succeeded ? "completed" : "blocked",
		epoch: worker.epoch + 1,
		updatedAt: now,
		finishedAt: now,
	};
	const nextWorkers = state.workers.slice();
	nextWorkers[idx] = updatedWorker;

	if (succeeded) {
		const coveredSet = new Set(Array.isArray(sideCoveredIds) ? sideCoveredIds : []);
		const targetTodos = worker.todos.filter((id) => id.startsWith("T-"));
		const uncoveredTodos = targetTodos.filter((id) => !coveredSet.has(id));
		if (coveredSet.size > 0 && uncoveredTodos.length === 0) {
			return ok({
				stale: false,
				worker: cloneWorker(updatedWorker),
				assumption: null,
				nextState: {
					...state,
					revision: state.revision + 1,
					workers: nextWorkers,
				},
			});
		}
		const assumptionKey = coveredSet.size > 0 ? uncoveredTodos : [...worker.todos];
		const assumption = {
			id: formatId("A", state.nextAssumptionSeq),
			kind: "complete",
			fromWorkerId: worker.id,
			key: assumptionKey,
			value: outputText ?? `Worker ${worker.id} completed.`,
			ack: false,
			presented: false,
			createdAt: now,
		};
		return ok({
			stale: false,
			worker: cloneWorker(updatedWorker),
			assumption: cloneAssumption(assumption),
			nextState: {
				...state,
				revision: state.revision + 1,
				nextAssumptionSeq: state.nextAssumptionSeq + 1,
				workers: nextWorkers,
				assumptions: [...state.assumptions, assumption],
				steward: {
					...state.steward,
					awaitingUser: false,
				},
			},
		});
	}

	const reason =
		errorText ??
		(outcome?.aborted
			? `Worker ${worker.id} was aborted unexpectedly.`
			: outputText
				? `Worker ${worker.id} exited abnormally.\n\n${outputText}`
				: `Worker ${worker.id} exited abnormally.`);

	const assumption = {
		id: formatId("A", state.nextAssumptionSeq),
		kind: "abnormal",
		fromWorkerId: worker.id,
		key: [...worker.todos],
		value: reason,
		ack: false,
		presented: false,
		createdAt: now,
	};
	return ok({
		stale: false,
		worker: cloneWorker(updatedWorker),
		assumption: cloneAssumption(assumption),
		nextState: {
			...state,
			revision: state.revision + 1,
			nextAssumptionSeq: state.nextAssumptionSeq + 1,
			workers: nextWorkers,
			assumptions: [...state.assumptions, assumption],
			steward: {
				...state.steward,
				awaitingUser: false,
			},
		},
	});
}

export function enterGlobalPause(state, { reason, emitBlocker = false, workerStatus = "queued", now }) {
	const cleanReason = trimOrNull(reason) ?? "Stopped by operator.";
	const affectedWorkerIds = [];
	const pauseQueued = workerStatus === "paused";
	const nextWorkers = state.workers.map((worker) => {
		if (isSelfWorker(worker)) return worker;
		if (worker.status === "running") {
			affectedWorkerIds.push(worker.id);
			return {
				...worker,
				status: workerStatus,
				epoch: worker.epoch + 1,
				updatedAt: now,
				...(pauseQueued ? { finishedAt: now } : {}),
			};
		}
		if (pauseQueued && worker.status === "queued") {
			affectedWorkerIds.push(worker.id);
			return {
				...worker,
				status: "paused",
				updatedAt: now,
				finishedAt: now,
			};
		}
		return worker;
	});

	let nextAssumptionSeq = state.nextAssumptionSeq;
	let nextAssumptions = state.assumptions;
	let assumption = null;
	if (emitBlocker) {
		const affectedRefs = state.workers
			.filter((w) => affectedWorkerIds.includes(w.id))
			.flatMap((w) => w.todos);
		const dedupRefs = [...new Set(affectedRefs)];
		assumption = {
			id: formatId("A", nextAssumptionSeq),
			kind: "blocker",
			fromWorkerId: null,
			key: dedupRefs,
			value:
				affectedWorkerIds.length > 0
					? `[Paused] ${summarizeTitle(cleanReason, 80)}\nReturned running Workers to queue: ${affectedWorkerIds.join(", ")}.`
					: `[Paused] ${cleanReason}`,
			ack: false,
			presented: false,
			createdAt: now,
		};
		nextAssumptionSeq += 1;
		nextAssumptions = [...state.assumptions, assumption];
	}

	return ok({
		affectedWorkerIds,
		assumption: assumption ? cloneAssumption(assumption) : null,
		nextState: {
			...state,
			revision: state.revision + 1,
			nextAssumptionSeq,
			globalPause: true,
			pauseReason: cleanReason,
			workers: nextWorkers,
			assumptions: nextAssumptions,
			steward: {
				...state.steward,
				state: state.steward.state === "WAKING" ? "IDLE" : state.steward.state,
				wakeEpoch: state.steward.wakeEpoch + 1,
				wakeNudgeStreak: 0,
			},
		},
	});
}

export function setPauseMode(state, { enginePaused, globalPause, pauseReason = null }) {
	const nextEnginePaused = enginePaused !== undefined ? Boolean(enginePaused) : state.enginePaused;
	const nextGlobalPause = globalPause !== undefined ? Boolean(globalPause) : state.globalPause;
	const nextReason = nextGlobalPause || nextEnginePaused ? trimOrNull(pauseReason) ?? state.pauseReason : null;
	return ok({
		nextState: {
			...state,
			revision: state.revision + 1,
			enginePaused: nextEnginePaused,
			globalPause: nextGlobalPause,
			pauseReason: nextReason,
		},
	});
}

export function isNonEmptyTodoText(value) {
	return isNonEmptyString(value);
}
