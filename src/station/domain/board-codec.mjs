// `.kanban/board.json` serialization & crash recovery codec.
//
// On restart, nothing auto-runs before the user speaks:
//   - If the board was not explicitly paused, any leftover active cards
//     (`todo`, `in-progress`, `in-review`) are recovered to `yielded` (preserving
//     revisions, feedback, reports, and session checkpoints, bumping epoch) so
//     Steward can resurrect them only if the user asks to continue.
//   - If the board was explicitly paused (`enginePaused` / `globalPause`),
//     `in-progress` / `in-review` orphans fall back to `todo` while staying paused.
//   - Unconsumed `triage` items keep `presented = true` so startup never wakes
//     Steward unprompted; they remain visible in `kanban://` when the user speaks.

import {
	ALL_CARD_COLUMNS,
	TRIAGE_KINDS,
	createInitialBoardState,
	normalizeLimits,
} from "./card-fsm.mjs";
import {
	cloneCard,
	cloneTriageItem,
	failure,
	isNonEmptyString,
	isPlainObject,
	normalizeModel,
	normalizeStringList,
	normalizeEstimate,
	ok,
	trimOrNull,
} from "./primitives.mjs";

export const BOARD_SCHEMA_VERSION = 1;

const COLUMN_SET = new Set(ALL_CARD_COLUMNS);
const TRIAGE_KIND_SET = new Set(TRIAGE_KINDS);

export function serializeBoard(state) {
	const payload = {
		version: BOARD_SCHEMA_VERSION,
		revision: state.revision,
		nextTriageSeq: state.nextTriageSeq,
		nextCardSeq: state.nextCardSeq,
		turnCardsEmitted: state.turnCardsEmitted,
		resurrectionsThisTurn: state.resurrectionsThisTurn,
		limits: { ...state.limits },
		chinese: state.chinese,
		enginePaused: Boolean(state.enginePaused),
		globalPause: Boolean(state.globalPause),
		pauseReason: state.pauseReason ?? null,
		triage: state.triage.map(cloneTriageItem),
		cards: state.cards.map(cloneCard),
	};
	return `${JSON.stringify(payload, null, 2)}\n`;
}

function nonNegInt(value, fallback = 0) {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function posSeq(value, fallback = 1) {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;
}

function manifestFields(card) {
	return Object.fromEntries(["devopsContextManifest", "qaContextManifest"].filter((key) => isPlainObject(card[key])).map((key) => [key,
		Object.fromEntries(Object.entries(card[key]).filter(([, hash]) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))),
	]));
}

function deliveryFields(item) {
	return Object.fromEntries(["devopsDeliverable", "qaDeliverable"].filter((key) => isPlainObject(item[key])).map((key) => [key, {
		text: typeof item[key].text === "string" ? item[key].text : null,
		siblings: normalizeStringList(item[key].siblings),
	}]));
}

/**
 * Numbering high-water invariant: `nextTriageSeq`/`nextCardSeq` must never
 * regress below any observed allocation channel. `diskFloor` is the largest
 * `T-xxx`/`K-xxx` numeral the host already found on disk (entity document
 * directories, execution logs, or archived boards). It is injected by the
 * restore ticket; the pure domain never touches the filesystem itself.
 */
/**
 * Salvage the numbering high water out of bytes that failed deserialization.
 * Even a schema-invalid board can still carry `nextCardSeq`/`nextTriageSeq`
 * and entity numerals; a quarantined corrupt board must never let allocation
 * regress below them. Pure string/JSON inspection only — no IO, no clock.
 */
export function salvageNumberingFloor(raw) {
	const floor = { card: 0, triage: 0 };
	let parsed = isPlainObject(raw) ? raw : null;
	if (!parsed) {
		try {
			parsed = JSON.parse(String(raw ?? ""));
		} catch {
			parsed = null;
		}
	}
	if (!isPlainObject(parsed)) return floor;
	const note = (id) => {
		const match = /^([KT])-(\d+)$/.exec(typeof id === "string" ? id : "");
		if (!match) return;
		const value = Number(match[2]);
		if (match[1] === "K") floor.card = Math.max(floor.card, value);
		else floor.triage = Math.max(floor.triage, value);
	};
	if (Number.isInteger(parsed.nextCardSeq) && parsed.nextCardSeq >= 1) floor.card = Math.max(floor.card, parsed.nextCardSeq - 1);
	if (Number.isInteger(parsed.nextTriageSeq) && parsed.nextTriageSeq >= 1) floor.triage = Math.max(floor.triage, parsed.nextTriageSeq - 1);
	for (const card of Array.isArray(parsed.cards) ? parsed.cards : []) note(card?.id);
	for (const item of Array.isArray(parsed.triage) ? parsed.triage : []) note(item?.id);
	return floor;
}

export function deserializeBoard(raw, { limitsOverride = null, now, diskFloor = null } = {}) {
	let parsed = raw;
	if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			return failure("INVALID_JSON", `Corrupt board.json: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (!isPlainObject(parsed)) {
		return failure("INVALID_BOARD", "Persisted board must be a JSON object.");
	}
	if (parsed.version !== BOARD_SCHEMA_VERSION) {
		return failure(
			"UNSUPPORTED_VERSION",
			`Unsupported board schema version ${String(parsed.version)} (expected ${BOARD_SCHEMA_VERSION}).`,
		);
	}
	if (!Array.isArray(parsed.triage) || !Array.isArray(parsed.cards)) {
		return failure("INVALID_BOARD", "Persisted board requires triage and cards arrays.");
	}

	// Legacy migration: pre-unbounded versions serialized their defaults
	// (`maxConcurrent: 3`, `maxCards: 24`, `maxRevisions: 2`, `maxNudges: 2`,
	// `maxResurrections: 6`) into board.json, indistinguishable from an explicit
	// override. Each persisted legacy default migrates to unbounded independently
	// whenever limitsOverride does not provide a defined value for that key; a
	// live explicit override (limitsOverride) always wins.
	const LEGACY_DEFAULTS = Object.freeze({
		maxConcurrent: 3,
		maxCards: 24,
		maxRevisions: 2,
		maxNudges: 2,
		maxResurrections: 6,
	});
	const persistedLimits = isPlainObject(parsed.limits) ? { ...parsed.limits } : {};
	for (const [key, legacyDefault] of Object.entries(LEGACY_DEFAULTS)) {
		if (persistedLimits[key] === legacyDefault && !(limitsOverride && limitsOverride[key] !== undefined)) persistedLimits[key] = Infinity;
	}
	const base = createInitialBoardState(limitsOverride ?? persistedLimits);
	const limits = normalizeLimits(limitsOverride ? { ...persistedLimits, ...limitsOverride } : persistedLimits);

	const triage = [];
	const seenTriage = new Set();
	for (let i = 0; i < parsed.triage.length; i += 1) {
		const item = parsed.triage[i];
		if (!isPlainObject(item) || !isNonEmptyString(item.id) || !TRIAGE_KIND_SET.has(item.kind)) {
			return failure("INVALID_BOARD", `Invalid triage entry at index ${i}.`);
		}
		if (seenTriage.has(item.id)) {
			return failure("INVALID_BOARD", `Duplicate triage id "${item.id}".`);
		}
		seenTriage.add(item.id);
		triage.push({
			id: item.id.trim(),
			kind: item.kind,
			fromCardId: trimOrNull(item.fromCardId),
			gen: typeof item.gen === "number" && Number.isInteger(item.gen) ? item.gen : 0,
			title: trimOrNull(item.title) ?? "(untitled)",
			body: trimOrNull(item.body) ?? "",
			...deliveryFields(item),
			scope: normalizeStringList(item.scope),
			// Never auto-wake Steward on restart before the user speaks; items stay
			// visible in kanban:// and the session baseline for the user's next turn.
			presented: true,
			createdAt: nonNegInt(item.createdAt, now),
		});
	}

	const wasPaused = Boolean(parsed.enginePaused || parsed.globalPause);
	const cards = [];
	const seenCards = new Set();
	const recoveredCardIds = [];
	for (let i = 0; i < parsed.cards.length; i += 1) {
		const card = parsed.cards[i];
		if (!isPlainObject(card) || !isNonEmptyString(card.id) || !COLUMN_SET.has(card.column)) {
			return failure("INVALID_BOARD", `Invalid card entry at index ${i}.`);
		}
		if (seenCards.has(card.id)) {
			return failure("INVALID_BOARD", `Duplicate card id "${card.id}".`);
		}
		seenCards.add(card.id);
		const isInFlight = card.column === "in-progress" || card.column === "in-review";
		const isUnconfirmedActive = !wasPaused && (isInFlight || card.column === "todo");
		const isOrphan = isInFlight || isUnconfirmedActive;
		if (isOrphan) recoveredCardIds.push(card.id.trim());
		const recoveredColumn = isUnconfirmedActive ? "yielded" : isInFlight ? "todo" : card.column;
		const recoveredReport = isUnconfirmedActive
			? (trimOrNull(card.report) ?? "Interrupted when previous session exited; awaiting user confirmation to continue or cancel.")
			: trimOrNull(card.report);
		cards.push({
			id: card.id.trim(),
			...(card.ownerId ? { ownerId: card.ownerId } : {}),
			column: recoveredColumn,
			title: trimOrNull(card.title) ?? "(untitled)",
			mission: trimOrNull(card.mission) ?? "",
			guards: normalizeStringList(card.guards),
			checks: normalizeStringList(card.checks),
			scope: normalizeStringList(card.scope),
			review: card.review === undefined ? true : Boolean(card.review),
			model: normalizeModel(card.model),
			qaModel: normalizeModel(card.qaModel),
			estimatedMinutes: normalizeEstimate(card.estimatedMinutes),
			gen: nonNegInt(card.gen, 0),
			epoch: nonNegInt(card.epoch, 0) + (isOrphan ? 1 : 0),
			revisions: nonNegInt(card.revisions, 0),
			...(isPlainObject(card.devopsSessionRef) ? { devopsSessionRef: { ...card.devopsSessionRef } } : {}),
			...(isPlainObject(card.qaSessionRef) ? { qaSessionRef: { ...card.qaSessionRef } } : {}),
			...(isPlainObject(card.qaChronicleCursor) ? { qaChronicleCursor: { ...card.qaChronicleCursor } } : {}),
			...(card.resurrectCount ? { resurrectCount: nonNegInt(card.resurrectCount) } : {}),
			...(isPlainObject(card.lastResurrection) ? { lastResurrection: { ...card.lastResurrection } } : {}),
			...(isPlainObject(card.pendingResume) ? { pendingResume: { ...card.pendingResume } }
				: card.column === "in-progress" && isPlainObject(card.lastResurrection) && card.lastResurrection.epoch + 2 === card.epoch ? { pendingResume: { ...card.lastResurrection } }
					: isOrphan && card.devopsSessionRef ? { pendingResume: { kind: "recovery" } } : {}),
			...(Array.isArray(card.pendingFileChanges) ? { pendingFileChanges: card.pendingFileChanges.filter((change) => isPlainObject(change) && typeof change.path === "string" && typeof change.diff === "string").slice(-8) } : {}),
			...(isPlainObject(card.contextUsage) ? { contextUsage: { ...card.contextUsage } } : {}),
			...manifestFields(card),
			...deliveryFields(card),
			lastFeedback: typeof card.lastFeedback === "string" && card.lastFeedback.trim() ? card.lastFeedback : null,
			devopsReport: typeof card.devopsReport === "string" && card.devopsReport.trim() ? card.devopsReport : null,
			report: recoveredReport,
			sourceTriageIds: normalizeStringList(card.sourceTriageIds),
			note: trimOrNull(card.note),
			createdAt: nonNegInt(card.createdAt, now),
			updatedAt: isOrphan ? now : nonNegInt(card.updatedAt, now),
			startedAt: typeof card.startedAt === "number" ? card.startedAt : null,
			finishedAt: isUnconfirmedActive ? now : (typeof card.finishedAt === "number" ? card.finishedAt : null),
		});
	}

	const maxTriageNum = triage.reduce((max, t) => {
		const m = /^T-(\d+)$/.exec(t.id);
		return m ? Math.max(max, Number(m[1])) : max;
	}, 0);
	const maxCardNum = cards.reduce((max, c) => {
		const m = /^K-(\d+)$/.exec(c.id);
		return m ? Math.max(max, Number(m[1])) : max;
	}, 0);
	// Defensive floor: disk entities (document dirs, logs) may carry numerals
	// higher than anything the board references (archived cards, consumed
	// triage, or a board.json written before those entities were created).
	const floorTriage = nonNegInt(diskFloor?.triage, 0);
	const floorCard = nonNegInt(diskFloor?.card, 0);

	const state = {
		...base,
		version: BOARD_SCHEMA_VERSION,
		revision: nonNegInt(parsed.revision, 0) + (recoveredCardIds.length > 0 ? 1 : 0),
		nextTriageSeq: Math.max(posSeq(parsed.nextTriageSeq, 1), maxTriageNum + 1, floorTriage + 1),
		nextCardSeq: Math.max(posSeq(parsed.nextCardSeq, 1), maxCardNum + 1, floorCard + 1),
		turnCardsEmitted: nonNegInt(parsed.turnCardsEmitted, 0),
		resurrectionsThisTurn: nonNegInt(parsed.resurrectionsThisTurn),
		limits,
		chinese: typeof parsed.chinese === "boolean" ? parsed.chinese : true,
		enginePaused: Boolean(parsed.enginePaused),
		globalPause: Boolean(parsed.globalPause),
		pauseReason: trimOrNull(parsed.pauseReason),
		triage,
		cards,
		steward: {
			state: "IDLE",
			awaitingUser: false,
			wakeNudgeStreak: 0,
			wakeEpoch: 0,
		},
	};
	return ok({ state, recoveredCardIds });
}
