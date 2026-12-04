// Pure 5-column Kanban FSM + Steward flatMap(Triage+ -> Todo*) transitions.
//
// Enforces CSP safety and liveness invariants by construction:
//   - No static dependency edges -> acyclic task graph (zero DAG deadlock/orphans).
//   - D1 Unique Terminal Emission: a review:true card emits 0 triage on in-progress -> in-review;
//     every card entering done/yielded/blocked emits exactly 1 terminal triage (report/blocker).
//   - D6/D7 Card, revision and resurrection budgets bound internal work.
//   - D9 Per-card monotonic epoch fences stale/cancelled tool calls and late completions.

import {
	cloneCard,
	cloneTriageItem,
	failure,
	formatId,
	isNonEmptyString,
	isPlainObject,
	normalizeModel,
	normalizeStringList,
	normalizeEstimate,
	timeAppraisal,
	ok,
	summarizeTitle,
	trimOrNull,
} from "./primitives.mjs";

export const TRIAGE_KINDS = Object.freeze(["user", "side", "report", "blocker"]);
export const ACTIVE_CARD_COLUMNS = Object.freeze(["todo", "in-progress", "in-review"]);
export const TERMINAL_CARD_COLUMNS = Object.freeze(["done", "yielded", "blocked", "cancelled"]);
export const ALL_CARD_COLUMNS = Object.freeze([...ACTIVE_CARD_COLUMNS, ...TERMINAL_CARD_COLUMNS]);

const TERMINAL_SET = new Set(TERMINAL_CARD_COLUMNS);

export const DEFAULT_LIMITS = Object.freeze({
	// Unbounded by default: no board/lifecycle budget caps unless explicitly
	// configured with finite positive integers.
	maxCards: Infinity,
	maxRevisions: Infinity,
	maxNudges: Infinity,
	maxResurrections: Infinity,
	maxConcurrent: Infinity,
});

// Limit normalizer: Infinity passes through; finite positive integers truncate
// and are preserved; undefined/null/0/negative/NaN/non-number fall back to the
// unbounded fallback (Infinity).
function limitValue(value, fallback) {
	if (value === Infinity) return Infinity;
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const n = Math.trunc(value);
	return n >= 1 ? n : fallback;
}

export function normalizeLimits(raw = {}) {
	const src = isPlainObject(raw) ? raw : {};
	return Object.freeze({
		maxCards: limitValue(src.maxCards, DEFAULT_LIMITS.maxCards),
		maxRevisions: limitValue(src.maxRevisions, DEFAULT_LIMITS.maxRevisions),
		maxNudges: limitValue(src.maxNudges, DEFAULT_LIMITS.maxNudges),
		maxResurrections: limitValue(src.maxResurrections, DEFAULT_LIMITS.maxResurrections),
		maxConcurrent: limitValue(src.maxConcurrent, DEFAULT_LIMITS.maxConcurrent),
	});
}

export function createInitialBoardState(limits = {}) {
	return {
		version: 1,
		revision: 0,
		nextTriageSeq: 1,
		nextCardSeq: 1,
		turnCardsEmitted: 0,
		resurrectionsThisTurn: 0,
		limits: normalizeLimits(limits),
		chinese: true,
		enginePaused: false,
		globalPause: false,
		pauseReason: null,
		triage: [],
		cards: [],
		steward: {
			state: "IDLE",
			awaitingUser: false,
			wakeNudgeStreak: 0,
			wakeEpoch: 0,
		},
	};
}

function findCardIndex(cards, cardId) {
	return cards.findIndex((card) => card.id === cardId);
}

export function withQaCheckpoint(card, manifest, cursor, ref) {
	const next = { ...card };
	if (manifest) next.qaContextManifest = { ...manifest };
	else delete next.qaContextManifest;
	if (cursor) next.qaChronicleCursor = { ...cursor };
	else delete next.qaChronicleCursor;
	if (ref) next.qaSessionRef = { ...ref };
	else if (ref === null) delete next.qaSessionRef;
	return next;
}

function replaceCardAt(cards, index, nextCard) {
	const copy = cards.slice();
	copy[index] = nextCard;
	return copy;
}

/**
 * Begin a new user turn: reset per-user-turn emission/resurrection budgets and
 * nudge state without duplicating the user's message into `triage` (DRY: user
 * prompts stay in Steward's conversation; `triage` holds async DevOps/QA items).
 * Idempotent across host `before_agent_start` policy retries.
 */
export function beginUserTurn(state) {
	if (
		state.turnCardsEmitted === 0 &&
		state.resurrectionsThisTurn === 0 &&
		!state.steward.awaitingUser &&
		state.steward.wakeNudgeStreak === 0
	) {
		return ok({ changed: false, nextState: state });
	}
	const nextState = {
		...state,
		revision: state.revision + 1,
		turnCardsEmitted: 0,
		resurrectionsThisTurn: 0,
		steward: {
			...state.steward,
			awaitingUser: false,
			wakeNudgeStreak: 0,
		},
	};
	return ok({ changed: true, nextState });
}

/**
 * DevOps or QA side-triage proposal. Non-blocking: never changes the card's column.
 */
export function enqueueSideProposals(state, { cardId, epoch, items, now }) {
	const idx = findCardIndex(state.cards, cardId);
	if (idx === -1) return failure("CARD_NOT_FOUND", `Card "${cardId}" does not exist.`);
	const card = state.cards[idx];
	if (card.epoch !== epoch) {
		return failure("CARD_STALE", `Card "${cardId}" epoch mismatch (expected ${card.epoch}, got ${epoch}).`);
	}
	if (card.column !== "in-progress" && card.column !== "in-review") {
		return failure("INVALID_STATE", `Card "${cardId}" is in "${card.column}" and cannot propose side-triage.`);
	}
	if (!Array.isArray(items) || items.length === 0) {
		return failure("INVALID_PROPOSALS", "kanban_propose requires a non-empty items array.");
	}
	const created = [];
	let seq = state.nextTriageSeq;
	for (let i = 0; i < items.length; i += 1) {
		const raw = items[i];
		if (!isPlainObject(raw)) {
			return failure("INVALID_PROPOSALS", `Proposal #${i} must be an object.`);
		}
		const title = trimOrNull(raw.title);
		const body = trimOrNull(raw.body ?? raw.description);
		if (!title || !body) {
			return failure("INVALID_PROPOSALS", `Proposal #${i} requires non-empty title and body.`);
		}
		created.push({
			id: formatId("T", seq),
			kind: "side",
			fromCardId: card.id,
			gen: card.gen,
			title,
			body,
			scope: normalizeStringList(raw.scope),
			presented: false,
			createdAt: now,
		});
		seq += 1;
	}
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextTriageSeq: seq,
		triage: [...state.triage, ...created],
		steward: {
			...state.steward,
			awaitingUser: false,
		},
	};
	return ok({ triageItems: created.map(cloneTriageItem), nextState });
}

function validateEmitCard(raw, index) {
	if (!isPlainObject(raw)) return failure("INVALID_CARD", `emit[${index}] must be an object.`);
	const title = trimOrNull(raw.title);
	const mission = trimOrNull(raw.mission);
	const guards = normalizeStringList(raw.guards);
	const checks = normalizeStringList(raw.checks);
	if (!title) return failure("INVALID_CARD", `emit[${index}].title must be a non-empty string.`);
	if (!mission) return failure("INVALID_CARD", `emit[${index}].mission must be a non-empty string.`);
	if (guards.length === 0) {
		return failure("INVALID_CARD", `emit[${index}].guards must contain at least one guarded-command outcome.`);
	}
	if (checks.length === 0) {
		return failure("INVALID_CARD", `emit[${index}].checks must contain at least one AI manual check.`);
	}
	const review = raw.review === undefined ? true : Boolean(raw.review);
	const scope = normalizeStringList(raw.scope);
	if (raw.model != null && typeof raw.model !== "string") return failure("INVALID_CARD", `emit[${index}].model must be a string.`);
	if (raw.qaModel != null && typeof raw.qaModel !== "string") return failure("INVALID_CARD", `emit[${index}].qaModel must be a string.`);
	const model = normalizeModel(raw.model);
	const qaModel = normalizeModel(raw.qaModel);
	const estimatedMinutes = normalizeEstimate(raw.estimatedMinutes);
	if (raw.estimatedMinutes != null && estimatedMinutes === null) return failure("INVALID_CARD", `emit[${index}].estimatedMinutes must be positive minutes or a duration like 10m.`);
	return ok({
		spec: { title, mission, guards, checks, scope, review, model, qaModel, estimatedMinutes },
	});
}

/**
 * Steward atomic dispatch & flatMap: Triage* -> Todo*.
 *
 * Atomically deletes every ID in `consume` (empty when dispatching directly from
 * a user message) and appends 0..N new cards into `todo`. Requires at least one
 * consumed triage ID or at least one emitted card; any validation or variant
 * failure rejects the entire batch.
 */
export function applyTriageFlatMap(state, { consume = [], emit = [], note = null, now }) {
	if (!Array.isArray(consume)) {
		return failure("INVALID_CONSUME", "consume must be an array of triage IDs (omit or pass [] for direct user dispatch).");
	}
	if (!Array.isArray(emit)) {
		return failure("INVALID_EMIT", "emit must be an array (use [] to acknowledge or dismiss without emitting cards).");
	}
	if (consume.length === 0 && emit.length === 0) {
		return failure("INVALID_CONSUME", "kanban_triage_apply requires at least one triage ID in consume or at least one card in emit.");
	}
	const consumeIds = [];
	const consumeSet = new Set();
	for (const rawId of consume) {
		const id = trimOrNull(rawId);
		if (!id) return failure("INVALID_CONSUME", "Every ID in consume must be a non-empty string.");
		if (consumeSet.has(id)) {
			return failure("DUPLICATE_CONSUME", `Duplicate triage ID "${id}" in consume.`);
		}
		consumeSet.add(id);
		consumeIds.push(id);
	}

	const triageById = new Map(state.triage.map((item) => [item.id, item]));
	const consumedItems = [];
	for (const id of consumeIds) {
		const item = triageById.get(id);
		if (!item) {
			return failure("TRIAGE_NOT_FOUND", `Triage item "${id}" does not exist or was already consumed.`, { id });
		}
		consumedItems.push(item);
	}

	const maxConsumedGen = consumedItems.length > 0 ? Math.max(...consumedItems.map((item) => item.gen)) : -1;
	const nextGen = Math.max(0, maxConsumedGen + 1);

	const validatedSpecs = [];
	if (emit.length > 0) {
		if (state.turnCardsEmitted + emit.length > state.limits.maxCards) {
			return failure(
				"CARD_LIMIT_EXCEEDED",
				`Emitting ${emit.length} card(s) would reach ${state.turnCardsEmitted + emit.length}, exceeding maxCards (${state.limits.maxCards}). Consume with emit: [] to converge.`,
				{
					turnCardsEmitted: state.turnCardsEmitted,
					requested: emit.length,
					maxCards: state.limits.maxCards,
				},
			);
		}
		for (let i = 0; i < emit.length; i += 1) {
			const res = validateEmitCard(emit[i], i);
			if (!res.ok) return res;
			validatedSpecs.push(res.spec);
		}
	}

	let nextCardSeq = state.nextCardSeq;
	const newCards = [];
	for (const spec of validatedSpecs) {
		newCards.push({
			id: formatId("K", nextCardSeq),
			column: "todo",
			title: spec.title,
			mission: spec.mission,
			guards: spec.guards,
			checks: spec.checks,
			scope: spec.scope,
			review: spec.review,
			model: spec.model,
			qaModel: spec.qaModel,
			estimatedMinutes: spec.estimatedMinutes,
			gen: nextGen,
			epoch: 0,
			revisions: 0,
			lastFeedback: null,
			devopsReport: null,
			report: null,
			sourceTriageIds: [...consumeIds],
			note: trimOrNull(note),
			createdAt: now,
			updatedAt: now,
			startedAt: null,
			finishedAt: null,
		});
		nextCardSeq += 1;
	}

	const remainingTriage = state.triage.filter((item) => !consumeSet.has(item.id));
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextCardSeq,
		turnCardsEmitted: state.turnCardsEmitted + newCards.length,
		triage: remainingTriage,
		cards: [...state.cards, ...newCards],
		steward: {
			...state.steward,
			wakeNudgeStreak: 0,
		},
	};
	return ok({
		consumed: consumeIds,
		emitted: newCards.map(cloneCard),
		note: trimOrNull(note),
		nextState,
	});
}

/**
 * DevOps native goal departure, fenced to the running epoch.
 */
export function applyGoalOutcome(state, { cardId, epoch, outcome, deliverable, now }) {
	if (!["complete", "pause", "drop"].includes(outcome)) return failure("INVALID_OUTCOME", "Expected a terminal goal operation.");
	const complete = outcome === "complete";
	const hasReport = Boolean(trimOrNull(deliverable?.text));
	if (complete && !hasReport) return failure("INVALID_REPORT", `Write a non-empty kanban://${cardId}/devops/SKILL.md first.`);
	const report = hasReport ? deliverable.text : outcome === "pause" ? "DevOps paused its goal." : "DevOps dropped its goal.";
	const idx = findCardIndex(state.cards, cardId);
	if (idx === -1) return failure("CARD_NOT_FOUND", `Card "${cardId}" does not exist.`);
	const card = state.cards[idx];
	if (card.epoch !== epoch) {
		return failure("CARD_STALE", `Card "${cardId}" epoch mismatch (expected ${card.epoch}, got ${epoch}).`);
	}
	if (card.column !== "in-progress") {
		return failure("INVALID_STATE", `Card "${cardId}" is in "${card.column}", expected "in-progress".`);
	}

	if (complete && card.review) {
		const nextCard = {
			...card,
			column: "in-review",
			devopsReport: report,
			devopsDeliverable: deliverable,
			epoch: card.epoch + 1,
			updatedAt: now,
		};
		const nextState = {
			...state,
			revision: state.revision + 1,
			cards: replaceCardAt(state.cards, idx, nextCard),
		};
		return ok({
			card: cloneCard(nextCard),
			triageItem: null,
			stopLoop: true,
			nextState,
		});
	}

	const nextColumn = complete ? "done" : outcome === "pause" ? "yielded" : "blocked";
	const triageKind = complete ? "report" : "blocker";
	const titlePrefix = complete ? "[Done]" : outcome === "pause" ? "[Yielded]" : "[Blocked]";
	const nextCard = {
		...card,
		column: nextColumn,
		devopsReport: report,
		devopsDeliverable: deliverable,
		report,
		epoch: card.epoch + 1,
		updatedAt: now,
		finishedAt: now,
	};
	const triageItem = {
		id: formatId("T", state.nextTriageSeq),
		kind: triageKind,
		fromCardId: card.id,
		gen: card.gen,
		title: `${titlePrefix} ${card.title}`,
		body: [hasReport ? null : report, timeAppraisal(card, now)].filter(Boolean).join("\n\n") || titlePrefix,
		devopsDeliverable: nextCard.devopsDeliverable,
		qaDeliverable: nextCard.qaDeliverable,
		scope: [...card.scope],
		presented: false,
		createdAt: now,
	};
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextTriageSeq: state.nextTriageSeq + 1,
		cards: replaceCardAt(state.cards, idx, nextCard),
		triage: [...state.triage, triageItem],
		steward: {
			...state.steward,
			awaitingUser: false,
		},
	};
	return ok({
		card: cloneCard(nextCard),
		triageItem: cloneTriageItem(triageItem),
		stopLoop: true,
		nextState,
	});
}

/**
 * QA terminal transition (`kanban_verdict`).
 *
 * - APPROVE  -> done + 1 report triage
 * - REVISE   -> todo (revisions+1, 0 triage) when revisions < maxRevisions; else blocked + 1 blocker triage
 * - BLOCK    -> blocked + 1 blocker triage
 */
export function applyVerdict(state, { cardId, epoch, decision, deliverable, now }) {
	if (!["APPROVE", "REVISE", "BLOCK"].includes(decision)) return failure("INVALID_DECISION", "kanban_verdict decision must be APPROVE, REVISE, or BLOCK.");
	const report = deliverable?.text;
	if (!trimOrNull(report)) return failure("INVALID_REPORT", `Write a non-empty kanban://${cardId}/qa/SKILL.md first.`);
	const idx = findCardIndex(state.cards, cardId);
	if (idx === -1) return failure("CARD_NOT_FOUND", `Card "${cardId}" does not exist.`);
	const card = state.cards[idx];
	if (card.epoch !== epoch) {
		return failure("CARD_STALE", `Card "${cardId}" epoch mismatch (expected ${card.epoch}, got ${epoch}).`);
	}
	if (card.column !== "in-review") {
		return failure("INVALID_STATE", `Card "${cardId}" is in "${card.column}", expected "in-review".`);
	}

	if (decision === "REVISE" && card.revisions < state.limits.maxRevisions) {
		const nextCard = {
			...card,
			column: "todo",
			revisions: card.revisions + 1,
			lastFeedback: report,
			qaDeliverable: deliverable,
			pendingResume: { kind: "qa-revise", feedback: report },
			epoch: card.epoch + 1,
			updatedAt: now,
		};
		const nextState = {
			...state,
			revision: state.revision + 1,
			cards: replaceCardAt(state.cards, idx, nextCard),
		};
		return ok({
			card: cloneCard(nextCard),
			triageItem: null,
			stopLoop: true,
			nextState,
		});
	}

	const approved = decision === "APPROVE";
	const nextColumn = approved ? "done" : "blocked";
	const triageKind = approved ? "report" : "blocker";
	const titlePrefix = approved
		? "[Approved]"
		: decision === "BLOCK"
			? "[Blocked by QA]"
			: `[Blocked: ${card.revisions}/${state.limits.maxRevisions} revisions]`;
	const nextCard = {
		...card,
		column: nextColumn,
		lastFeedback: approved ? card.lastFeedback : report,
		qaDeliverable: deliverable,
		report,
		epoch: card.epoch + 1,
		updatedAt: now,
		finishedAt: now,
	};
	const triageItem = {
		id: formatId("T", state.nextTriageSeq),
		kind: triageKind,
		fromCardId: card.id,
		gen: card.gen,
		title: `${titlePrefix} ${card.title}`,
		body: timeAppraisal(card, now) || titlePrefix,
		devopsDeliverable: nextCard.devopsDeliverable,
		qaDeliverable: nextCard.qaDeliverable,
		scope: [...card.scope],
		presented: false,
		createdAt: now,
	};
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextTriageSeq: state.nextTriageSeq + 1,
		cards: replaceCardAt(state.cards, idx, nextCard),
		triage: [...state.triage, triageItem],
		steward: {
			...state.steward,
			awaitingUser: false,
		},
	};
	return ok({
		card: cloneCard(nextCard),
		triageItem: cloneTriageItem(triageItem),
		stopLoop: true,
		nextState,
	});
}

/**
 * Reconcile a DevOps or QA task that returned WITHOUT calling its terminal tool.
 * Guarantees no card ever vanishes silently.
 */
export function reconcileAbnormalExit(state, { cardId, epoch, stage, outcome, now }) {
	const idx = findCardIndex(state.cards, cardId);
	if (idx === -1) return ok({ stale: true, card: null, triageItem: null, nextState: state });
	const card = state.cards[idx];
	if (card.epoch !== epoch) {
		return ok({ stale: true, card: cloneCard(card), triageItem: null, nextState: state });
	}
	const expectedColumn = stage === "qa" ? "in-review" : "in-progress";
	if (card.column !== expectedColumn) {
		return ok({ stale: true, card: cloneCard(card), triageItem: null, nextState: state });
	}

	const text = trimOrNull(outcome?.text);
	const errorText = trimOrNull(outcome?.error);
	// No normal task return substitutes for a terminal goal operation or verdict.
	const reason =
		errorText ??
		(outcome?.aborted
			? `Stage "${stage}" was aborted unexpectedly.`
			: stage === "qa"
				? `QA exited without calling kanban_verdict.${text ? `\n\nLast output:\n${text}` : ""}`
				: `DevOps exited without a terminal goal operation.${text ? `\n\nLast output:\n${text}` : ""}`);
	const terminalReport = [reason, timeAppraisal(card, now)].filter(Boolean).join("\n\n");

	const nextCard = {
		...card,
		column: "blocked",
		report: terminalReport,
		epoch: card.epoch + 1,
		updatedAt: now,
		finishedAt: now,
	};
	const triageItem = {
		id: formatId("T", state.nextTriageSeq),
		kind: "blocker",
		fromCardId: card.id,
		gen: card.gen,
		title: `[Blocked: ${stage} exit] ${card.title}`,
		body: terminalReport,
		devopsDeliverable: stage === "devops" ? outcome?.deliverable : card.devopsDeliverable,
		qaDeliverable: stage === "qa" ? outcome?.deliverable : card.qaDeliverable,
		scope: [...card.scope],
		presented: false,
		createdAt: now,
	};
	const nextState = {
		...state,
		revision: state.revision + 1,
		nextTriageSeq: state.nextTriageSeq + 1,
		cards: replaceCardAt(state.cards, idx, nextCard),
		triage: [...state.triage, triageItem],
		steward: {
			...state.steward,
			awaitingUser: false,
		},
	};
	return ok({
		stale: false,
		card: cloneCard(nextCard),
		triageItem: cloneTriageItem(triageItem),
		nextState,
	});
}

/**
 * Steward cancels any non-terminal card. Increments epoch to fence late writes.
 */
export function cancelCard(state, { id, reason = null, now }) {
	const cardId = trimOrNull(id);
	if (!cardId) return failure("INVALID_ID", "kanban_cancel requires a non-empty card id.");
	const idx = findCardIndex(state.cards, cardId);
	if (idx === -1) return failure("CARD_NOT_FOUND", `Card "${cardId}" does not exist.`);
	const card = state.cards[idx];
	if (TERMINAL_SET.has(card.column)) {
		return failure("ALREADY_TERMINAL", `Card "${cardId}" is already in terminal column "${card.column}".`);
	}
	const wasInFlight = card.column === "in-progress" || card.column === "in-review";
	const nextCard = {
		...card,
		column: "cancelled",
		report: trimOrNull(reason) ?? "Cancelled by Steward.",
		epoch: card.epoch + 1,
		updatedAt: now,
		finishedAt: now,
	};
	const nextState = {
		...state,
		revision: state.revision + 1,
		cards: replaceCardAt(state.cards, idx, nextCard),
	};
	return ok({ card: cloneCard(nextCard), wasInFlight, nextState });
}

/** Requeue any card, fencing an unreconciled stage even if it already returned to todo. */
export function resurrectCard(state, { id, reason, instructions, hasSlot = false, now }) {
	const cardId = trimOrNull(id);
	if (!cardId) return failure("INVALID_ID", "kanban_resurrect requires a non-empty card id.");
	const cleanReason = trimOrNull(reason);
	if (!cleanReason) return failure("INVALID_REASON", "kanban_resurrect requires a non-empty reason.");
	const idx = findCardIndex(state.cards, cardId);
	if (idx === -1) return failure("CARD_NOT_FOUND", `Card "${cardId}" does not exist.`);
	const card = state.cards[idx];
	if (state.resurrectionsThisTurn >= state.limits.maxResurrections) {
		return failure("RESURRECTION_LIMIT_EXCEEDED", `Resurrection budget exhausted (${state.limits.maxResurrections} per user turn).`);
	}
	const unchanged = card.column === "todo" && !hasSlot;
	const steward = state.steward.awaitingUser || state.steward.wakeNudgeStreak
		? { ...state.steward, awaitingUser: false, wakeNudgeStreak: 0 }
		: state.steward;
	if (unchanged) return ok({ card: cloneCard(card), unchanged, nextState: steward === state.steward ? state : {
		...state, revision: state.revision + 1, resurrectionsThisTurn: state.resurrectionsThisTurn + 1, steward,
	} });
	const resurrection = { kind: "resurrection", reason: cleanReason, instructions: trimOrNull(instructions), column: card.column, epoch: card.epoch, at: now };
	const nextCard = {
		...card,
		column: "todo",
		epoch: card.epoch + 1,
		updatedAt: now,
		finishedAt: null,
		resurrectCount: (card.resurrectCount ?? 0) + 1,
		lastResurrection: resurrection,
		pendingResume: resurrection,
	};
	return ok({ card: cloneCard(nextCard), unchanged, nextState: {
		...state,
		revision: state.revision + 1,
		resurrectionsThisTurn: state.resurrectionsThisTurn + 1,
		cards: replaceCardAt(state.cards, idx, nextCard),
		steward,
	} });
}

/**
 * Hard stop / usage-limit circuit breaker: return all in-progress and in-review
 * cards safely to `todo` (bumping epoch, preserving revisions/feedback) without
 * marking them failed, and set globalPause = true.
 */
export function enterGlobalPause(state, { reason, emitBlocker = false, now }) {
	const cleanReason = trimOrNull(reason) ?? "Stopped by operator.";
	const affectedCardIds = [];
	const nextCards = state.cards.map((card) => {
		if (card.column !== "in-progress" && card.column !== "in-review") return card;
		affectedCardIds.push(card.id);
		return {
			...card,
			column: "todo",
			epoch: card.epoch + 1,
			updatedAt: now,
		};
	});

	let nextTriageSeq = state.nextTriageSeq;
	let nextTriage = state.triage;
	let triageItem = null;
	if (emitBlocker) {
		triageItem = {
			id: formatId("T", nextTriageSeq),
			kind: "blocker",
			fromCardId: null,
			gen: 0,
			title: `[Paused] ${summarizeTitle(cleanReason, 56)}`,
			body: affectedCardIds.length > 0
				? `${cleanReason}\nReturned in-flight cards to todo: ${affectedCardIds.join(", ")}.`
				: cleanReason,
			scope: [],
			presented: false,
			createdAt: now,
		};
		nextTriageSeq += 1;
		nextTriage = [...state.triage, triageItem];
	}

	const nextState = {
		...state,
		revision: state.revision + 1,
		nextTriageSeq,
		globalPause: true,
		pauseReason: cleanReason,
		cards: nextCards,
		triage: nextTriage,
	};
	return ok({
		affectedCardIds,
		triageItem: triageItem ? cloneTriageItem(triageItem) : null,
		nextState,
	});
}

export function setPauseMode(state, { enginePaused, globalPause, pauseReason = null }) {
	const nextEnginePaused = enginePaused !== undefined ? Boolean(enginePaused) : state.enginePaused;
	const nextGlobalPause = globalPause !== undefined ? Boolean(globalPause) : state.globalPause;
	const nextReason = nextGlobalPause || nextEnginePaused ? trimOrNull(pauseReason) ?? state.pauseReason : null;
	const nextState = {
		...state,
		revision: state.revision + 1,
		enginePaused: nextEnginePaused,
		globalPause: nextGlobalPause,
		pauseReason: nextReason,
	};
	return ok({ nextState });
}
