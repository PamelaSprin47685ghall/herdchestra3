// BoardStation: the sole synchronous Rich Aggregate Root for Herdchestra 3.
//
// Ticket Station Method (AGENTS.md):
//   - Every method is a plain synchronous function (NO async/await).
//   - Every mutating method follows Compute -> Commit -> Tail-Dispatch.
//   - Never imports host code; all waits are delegated to injected ticket
//     capabilities at the tail of each method.

import {
	applyTriageFlatMap,
	applyVerdict,
	withQaCheckpoint,
	beginUserTurn,
	cancelCard,
	createInitialBoardState,
	enqueueSideProposals,
	enterGlobalPause,
	applyGoalOutcome,
	reconcileAbnormalExit,
	resurrectCard,
	setPauseMode,
} from "./domain/card-fsm.mjs";
import { applyUsageSample, summarizeContextUsage } from "./domain/context-usage.mjs";
import { deserializeBoard, salvageNumberingFloor, serializeBoard } from "./domain/board-codec.mjs";
import { KanbanDelta } from "./domain/kanban-delta.mjs";
import { formatFileChange } from "./domain/text-diff.mjs";
import { planEffects, planStageSpec, projectSummary } from "./domain/board-planners.mjs";
import {
	DEFAULT_MODEL,
	cloneCard,
	cloneTriageItem,
	failure,
	normalizeModel,
	ok,
	timeAppraisal,
	trimOrNull,
} from "./domain/primitives.mjs";
import { buildStewardSystemPrompt, buildStewardWakePrompt, CHINESE_REMINDER, withChinese } from "./domain/prompts.mjs";
import { commitDispatches, selectDispatches } from "./domain/scheduler.mjs";
import {
	claimUnpresentedBatch,
	isBoardActive,
	markStewardActive,
	planWakeForUnpresented,
	reconcileStewardEnd,
	reconcileWakeFailure,
	shouldHoldRun,
} from "./domain/steward-wake.mjs";
import { extractSessionError, isUsageLimitError } from "./domain/usage-limit.mjs";

const REQUIRED_TICKETS = [
	"runStage",
	"wakeSteward",
	"persistBoard",
	"syncRunHold",
	"publishBoard",
];

function assertTickets(tickets) {
	if (!tickets || typeof tickets !== "object") {
		throw new TypeError("BoardStation requires a tickets capability object.");
	}
	for (const name of REQUIRED_TICKETS) {
		if (typeof tickets[name] !== "function") {
			throw new TypeError(`BoardStation missing required ticket capability: ${name}`);
		}
	}
}

function slotKeyOf(cardId, epoch) {
	return `${cardId}:${epoch}`;
}

export class BoardStation {
	#state;
	#tickets;
	#clock;
	#limitsOverride;
	#chineseOverride;
	#defaultModel;
	#isInteractive;
	// Domain-level cooperative cancellation handles (AGENTS.md §2.2), keyed by `${cardId}:${epoch}`.
	#runningSlots = new Map();
	// Raw context measurements and per-model density; summaries persist on cards.
	#cardUsage = new Map();
	#modelDensity = new Map();
	#delta = new KanbanDelta();
	#deltaState;
	#ownerId;
	#onDelta;
	#canDeliverDelta;
	#persistInFlight = false;
	#latestRequestedRev = -1;
	#lastPersistedRev = -1;

	constructor({
		tickets,
		limits = null,
		chinese = null,
		defaultModel = null,
		clock = () => Date.now(),
		isInteractive = () => true,
		ownerId = null,
		onDelta = null,
		canDeliverDelta = null,
	} = {}) {
		assertTickets(tickets);
		this.#tickets = Object.freeze({ ...tickets });
		this.#clock = typeof clock === "function" ? clock : () => Date.now();
		this.#limitsOverride = limits;
		this.#defaultModel = defaultModel;
		this.#isInteractive = typeof isInteractive === "function" ? isInteractive : () => true;
		this.#state = { ...createInitialBoardState(limits ?? {}), chinese: chinese ?? true };
		this.#chineseOverride = chinese;
		this.#ownerId = ownerId;
		this.#onDelta = onDelta;
		this.#canDeliverDelta = canDeliverDelta;
		this.#deltaState = this.#state;
		this.#delta.subscribe("steward", "index");
	}

	#boardContextUsage(state = this.#state) {
		let peak = null;
		for (const { id: cardId, contextUsage: usage } of state.cards) {
			if (usage && (!peak || usage.tokens > peak.tokens)) peak = { ...usage, cardId };
		}
		return peak;
	}

	#boardUsageField(state = this.#state) {
		const usage = this.#boardContextUsage(state);
		return usage ? { contextUsage: usage } : {};
	}

	// A terminal tool advances the epoch before its own stage releases the slot.
	#planDevOpsResult(state, cardId, epoch, slot, rawResult, now) {
		if (slot.cancelled) return { state, usage: null };
		const card = state.cards.find((entry) => entry.id === cardId);
		if (!card || card.epoch !== epoch + Number(slot.terminalCommitted)) return { state, usage: null };
		const usage = this.#measureUsage(card, rawResult, now);
		const contextUsage = usage && summarizeContextUsage(usage.result.card);
		const sessionRef = rawResult?.sessionRef;
		const invalidateRef = rawResult?.sessionResumed === false && !sessionRef && card.devopsSessionRef;
		if (!contextUsage && !sessionRef && !invalidateRef) return { state, usage };
		const next = { ...card, ...(contextUsage ? { contextUsage } : {}) };
		if (sessionRef) next.devopsSessionRef = { ...sessionRef };
		else if (invalidateRef) delete next.devopsSessionRef;
		return { state: { ...state, revision: state.revision + 1, cards: state.cards.map((entry) => entry === card ? next : entry) }, usage };
	}

	#measureUsage(card, rawResult, now) {
		if (!rawResult?.usage) return null;
		const cardId = card.id;
		const model =
			typeof rawResult.model === "string" && rawResult.model ? rawResult.model : (card.model ?? null);
		const densityKey = model ?? "default";
		const result = applyUsageSample(this.#cardUsage.get(cardId), this.#modelDensity.get(densityKey), {
			usage: rawResult.usage,
			model,
			contextWindow: rawResult.contextWindow,
			header: rawResult.header,
			sentChars: rawResult.sentChars,
			pendingChars: rawResult.pendingChars,
			now,
		});
		return result ? { cardId, densityKey, result } : null;
	}

	#now() {
		return this.#clock();
	}

	#summaryProjection(state = this.#state) {
		return projectSummary(state, this.#runningSlots.size, this.#boardUsageField(state));
	}

	/**
	 * Compute + Commit ready stage dispatches, returning the StageSpecs to launch
	 * strictly at the tail of the caller.
	 */
	#resolveDefaultModel() {
		const raw = typeof this.#defaultModel === "function" ? this.#defaultModel() : this.#defaultModel;
		return normalizeModel(raw) ?? DEFAULT_MODEL;
	}

	#planReadyDispatches(state, now, runningSlots = this.#runningSlots) {
		const runningIds = new Set([...runningSlots.values()].map((slot) => slot.cardId));
		const dispatches = selectDispatches(state, runningIds, this.#ownerId);
		if (dispatches.length === 0) return { nextState: state, slots: [], stageSpecs: [] };
		const committed = commitDispatches(state, dispatches, now);
		const summary = projectSummary(committed.nextState, runningSlots.size, this.#boardUsageField(state));
		const defaultModel = this.#resolveDefaultModel();
		const slots = committed.launches.map((launch) => {
			const controller = new AbortController();
			return { launch, controller, spec: planStageSpec(launch, summary, controller.signal, state.chinese, defaultModel) };
		});
		return { nextState: committed.nextState, slots, stageSpecs: slots.map(({ spec }) => spec) };
	}

	#commitDispatchPlan(plan) {
		this.#state = plan.nextState;
		for (const { launch, controller, spec } of plan.slots) {
			const key = slotKeyOf(launch.card.id, launch.epoch);
			this.#runningSlots.set(key, {
				slotKey: key,
				cardId: launch.card.id,
				stage: launch.stage,
				epoch: launch.epoch,
				controller,
				subscriberId: spec.id,
				terminalCommitted: false,
				cancelled: false,
			});
			this.#delta.subscribe(spec.id, launch.card.id);
		}
	}

	/**
	 * Tail-dispatch all side effects after state commit is 100% finished.
	 */
	#tailDispatch({
		persist = false,
		publish = false,
		stageSpecs = [],
		wake = null,
		aborts = [],
		fileEvent,
	} = {}) {
		const plan = planEffects(this.#state, this.#deltaState, {
			interactive: this.#isInteractive(), runningCount: this.#runningSlots.size,
			persist, publish, snapshot: publish ? this.snapshot() : null, stageSpecs, wake, aborts,
		});
		for (const event of plan.deltas) {
			this.#delta.append(plan.revision, event.id, event.op, event.changes);
		}
		if (fileEvent) this.#delta.append(plan.revision, fileEvent.id, "updated", { file: fileEvent.change });
		this.#deltaState = this.#state;
		for (const item of plan.aborts) {
			try {
				item.controller.abort(item.reason);
			} catch {
				// Abort listener errors must not disrupt other cancellations.
			}
		}
		const deliveries = this.#onDelta ? this.#delta.deliveries(this.#canDeliverDelta) : [];
		if (deliveries.length) this.#onDelta(deliveries);
		this.#tickets.syncRunHold(plan.hold);
		if (plan.persist) this.#requestPersist(plan.revision);
		if (plan.publish) this.#tickets.publishBoard(plan.snapshot);
		for (const spec of plan.stageSpecs) this.#tickets.runStage(spec);
		if (plan.wake) this.#tickets.wakeSteward(plan.wake);
	}

	#requestPersist(revision) {
		this.#latestRequestedRev = Math.max(this.#latestRequestedRev, revision);
		if (this.#persistInFlight || this.#latestRequestedRev <= this.#lastPersistedRev) return;
		this.#persistInFlight = true;
		this.#tickets.persistBoard({ revision: this.#state.revision, serialized: this.serializedBoard() });
	}

	reconcilePersist({ revision, ok }) {
		this.#persistInFlight = false;
		if (!ok) return;
		this.#lastPersistedRev = Math.max(this.#lastPersistedRev, revision);
		if (this.#latestRequestedRev > this.#lastPersistedRev) this.#requestPersist(this.#latestRequestedRev);
	}

	reconcileRestore(raw, { diskFloor = null } = {}) {
		if (raw === null || raw === undefined) {
			if (diskFloor && (diskFloor.card > 0 || diskFloor.triage > 0)) this.#applyDiskFloor(diskFloor);
			return { ok: true, restored: false, recoveredCardIds: [] };
		}
		const result = this.restore(raw, { diskFloor });
		return result.ok ? { ok: true, restored: true, ...result } : result;
	}

	// Fresh-board high water: leftover entity documents/logs outrank the empty board.
	#applyDiskFloor({ card = 0, triage = 0 } = {}) {
		const nextCardSeq = Math.max(this.#state.nextCardSeq, card + 1);
		const nextTriageSeq = Math.max(this.#state.nextTriageSeq, triage + 1);
		if (nextCardSeq === this.#state.nextCardSeq && nextTriageSeq === this.#state.nextTriageSeq) return;
		this.#state = { ...this.#state, nextCardSeq, nextTriageSeq };
	}

	// =========================================================================
	// Read-only Views & Serialization
	// =========================================================================

	isStageActive(cardId, epoch, stage) {
		const slot = this.#runningSlots.get(slotKeyOf(cardId, epoch));
		return slot?.stage === stage && !slot.cancelled && !slot.terminalCommitted;
	}

	revision() {
		return this.#state.revision;
	}

	subscribe(subscriberId, entity) { this.#delta.subscribe(subscriberId, entity); return ok({}); }
	unsubscribe(subscriberId) { this.#delta.unsubscribe(subscriberId); return ok({}); }
	markNeedsFullResync(subscriberId) { this.#delta.markNeedsFullResync(subscriberId); }
	drainDeltas(subscriberId) {
		const result = this.#delta.drain(subscriberId);
		if (Array.isArray(result)) return result;
		const entities = this.#delta.entities(subscriberId);
		const items = [...this.#state.cards, ...this.#state.triage];
		const project = ({ id, title, column, kind }) => ({ id, title, status: column ?? kind });
		return { ...result, baseline: {
			revision: this.#state.revision, counts: this.#summaryProjection().counts, total: items.length,
			index: items.slice(0, 12).map(project),
			subscribed: items.filter((item) => entities.includes(item.id)).slice(0, 6).map(project),
		} };
	}

	recordKanbanFileChange({ entity, file, before, after }) {
		const change = formatFileChange(file, before, after);
		if (!change) return;
		const card = this.#state.cards.find((entry) => entry.id === entity);
		const id = entity ?? "index";
		const next = { ...this.#state, revision: this.#state.revision + 1 };
		if (card) {
			const pendingFileChanges = [...(card.pendingFileChanges ?? []).slice(-7), change];
			next.cards = next.cards.map((entry) => entry === card ? { ...card, pendingFileChanges } : entry);
		}
		this.#state = next;
		this.#tailDispatch({ persist: true, fileEvent: { id, change } });
	}

	captureStageFileChanges(cardId, epoch) {
		const card = this.#state.cards.find((entry) => entry.id === cardId && entry.epoch === epoch);
		if (!card?.pendingFileChanges) return null;
		const { pendingFileChanges, ...next } = card;
		this.#state = { ...this.#state, revision: this.#state.revision + 1, cards: this.#state.cards.map((entry) => entry === card ? next : entry) };
		this.#tailDispatch({ persist: true });
		return pendingFileChanges;
	}

	chineseCommand(args = "") {
		const words = String(args ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
		if (words[0] === "chinese") words.shift();
		const action = words[0] ?? "status";
		if (words.length > 1 || !["status", "on", "off", "toggle"].includes(action)) return { ok: false, message: "Usage: /herd chinese [on|off|toggle|status]" };
		const enabled = action === "toggle" ? !this.#state.chinese : action === "status" ? this.#state.chinese : action === "on";
		if (enabled !== this.#state.chinese) {
			this.#state = { ...this.#state, chinese: enabled, revision: this.#state.revision + 1 };
			this.#tailDispatch({ persist: true, publish: true });
		}
		return { ok: true, chinese: enabled, message: `chinese=${enabled ? "on" : "off"}` };
	}

	stewardSystemPrompt() { return withChinese(buildStewardSystemPrompt(), this.#state.chinese); }
	chineseReminder() { return this.#state.chinese ? CHINESE_REMINDER : ""; }

	serializedBoard() {
		return serializeBoard(this.#state);
	}

	isActive() {
		return isBoardActive(this.#state);
	}

	shouldHoldRun() {
		return shouldHoldRun(this.#state, {
			interactive: this.#isInteractive(),
			runningCount: this.#runningSlots.size,
		});
	}

	runningCount() {
		return this.#runningSlots.size;
	}

	snapshot() {
		const summary = this.#summaryProjection(this.#state);
		return {
			version: this.#state.version,
			revision: this.#state.revision,
			limits: { ...this.#state.limits },
			chinese: this.#state.chinese,
			turnCardsEmitted: this.#state.turnCardsEmitted,
			resurrectionsThisTurn: this.#state.resurrectionsThisTurn,
			enginePaused: this.#state.enginePaused,
			globalPause: this.#state.globalPause,
			pauseReason: this.#state.pauseReason,
			steward: { ...this.#state.steward },
			counts: summary.counts,
			runningCount: this.#runningSlots.size,
			...this.#boardUsageField(),
			active: summary.active,
			triage: this.#state.triage.map(cloneTriageItem),
			cards: this.#state.cards.map(cloneCard),
		};
	}

	boardView({ includeArchived = false } = {}) {
		const summary = this.#summaryProjection(this.#state);
		const columns = {
			triage: this.#state.triage.map((item) => ({
				id: item.id,
				kind: item.kind,
				fromCardId: item.fromCardId,
				gen: item.gen,
				title: item.title,
				body: item.body,
				scope: [...item.scope],
				presented: item.presented,
			})),
			todo: [],
			"in-progress": [],
			"in-review": [],
			done: [],
		};
		if (includeArchived) {
			columns.yielded = [];
			columns.blocked = [];
			columns.cancelled = [];
		}
		for (const card of this.#state.cards) {
			const bucket = columns[card.column];
			if (!bucket) continue;
			bucket.push({
				id: card.id,
				title: card.title,
				...(card.contextUsage ? { contextUsage: { ...card.contextUsage } } : {}),
				column: card.column,
				gen: card.gen,
				revisions: card.revisions,
				review: card.review,
				scope: [...card.scope],
				hasFeedback: Boolean(card.lastFeedback),
			});
		}
		return ok({
			revision: this.#state.revision,
			counts: summary.counts,
			turnCardsEmitted: this.#state.turnCardsEmitted,
			resurrectionsThisTurn: this.#state.resurrectionsThisTurn,
			limits: { ...this.#state.limits },
			enginePaused: this.#state.enginePaused,
			globalPause: this.#state.globalPause,
			pauseReason: this.#state.pauseReason,
			runningCount: this.#runningSlots.size,
			...this.#boardUsageField(),
			columns,
		});
	}

	cardView(rawId) {
		const id = trimOrNull(rawId);
		if (!id) return failure("INVALID_ID", "A non-empty entity ID is required.");
		const card = this.#state.cards.find((entry) => entry.id === id);
		if (card) return ok({ entity: "card", card: { ...cloneCard(card), timeAppraisal: timeAppraisal(card, card.finishedAt ?? (card.column === "in-review" ? card.updatedAt : null)) } });
		const triage = this.#state.triage.find((entry) => entry.id === id);
		if (triage) return ok({ entity: "triage", triage: cloneTriageItem(triage) });
		return failure("NOT_FOUND", `No card or triage item found with id "${id}".`);
	}

	// =========================================================================
	// Persistence Restore
	// =========================================================================

	restore(rawBoard, { diskFloor = null } = {}) {
		const now = this.#now();
		const res = deserializeBoard(rawBoard, {
			limitsOverride: this.#limitsOverride,
			now,
			diskFloor,
		});
		if (!res.ok) {
			// Numbering high-water invariant even when the bytes are unusable: the
			// board is treated as empty (the host quarantines/resets it), so the
			// fresh state must still inherit every observable allocation channel —
			// disk entities/logs/quarantines via `diskFloor` plus any seq counters
			// or entity numerals salvageable from the corrupt payload itself.
			const salvaged = salvageNumberingFloor(rawBoard);
			const floor = {
				card: Math.max(diskFloor?.card ?? 0, salvaged.card),
				triage: Math.max(diskFloor?.triage ?? 0, salvaged.triage),
			};
			if (floor.card > 0 || floor.triage > 0) this.#applyDiskFloor(floor);
			return res;
		}
		// Compute & Commit: never auto-dispatch subagents or auto-wake Steward on
		// startup before the user speaks; recovered work awaits explicit confirmation.
		this.#state = { ...res.state, chinese: this.#chineseOverride ?? res.state.chinese };

		// Tail-Dispatch
		this.#tailDispatch({
			persist: res.recoveredCardIds.length > 0,
			publish: true,
			stageSpecs: [],
			wake: null,
		});
		return ok({
			recoveredCardIds: res.recoveredCardIds,
			dispatched: [],
		});
	}

	// =========================================================================
	// Event Gatekeepers (External Host Events -> 0/1/N Tickets)
	// =========================================================================

	onUserPrompt() {
		const res = beginUserTurn(this.#state);
		if (!res.ok) return res;
		if (!res.changed) return ok({ changed: false });
		this.#state = res.nextState;
		this.#tailDispatch({ persist: true, publish: true });
		return ok({ changed: true });
	}

	onStewardStart() {
		this.#state = markStewardActive(this.#state);
		this.#tailDispatch({ publish: true });
		return ok({ stewardState: this.#state.steward.state });
	}

	onStewardEnd({ askedUser = false } = {}) {
		const now = this.#now();
		const endPlan = reconcileStewardEnd(this.#state, {
			askedUser: Boolean(askedUser),
			interactive: this.#isInteractive(),
		});
		const dispatch = this.#planReadyDispatches(endPlan.nextState, now);
		const { stageSpecs } = dispatch;
		this.#commitDispatchPlan(dispatch);
		this.#tailDispatch({
			persist: endPlan.nudge || stageSpecs.length > 0,
			publish: true,
			stageSpecs,
			wake: endPlan.wake ? { wakeEpoch: endPlan.wakeEpoch, nudge: endPlan.nudge } : null,
		});
		return ok({
			woke: endPlan.wake,
			nudge: endPlan.nudge,
			stewardState: this.#state.steward.state,
		});
	}

	onPauseToggle(mode = "toggle-soft", reason = null) {
		const now = this.#now();
		if (mode === "hard") {
			return this.#triggerGlobalPause(reason ?? "Hard stop requested by operator.", {
				emitBlocker: false,
				now,
			});
		}
		if (mode === "resume") {
			const res = setPauseMode(this.#state, {
				enginePaused: false,
				globalPause: false,
				pauseReason: null,
			});
			const dispatch = this.#planReadyDispatches(res.nextState, now);
			const wakePlan = planWakeForUnpresented(dispatch.nextState);
			const { stageSpecs } = dispatch;
			this.#commitDispatchPlan({ ...dispatch, nextState: wakePlan.nextState });
			this.#tailDispatch({
				persist: true,
				publish: true,
				stageSpecs,
				wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
			});
			return ok({
				enginePaused: false,
				globalPause: false,
				dispatched: stageSpecs.map((s) => s.cardId),
			});
		}
		// Default: toggle soft pause (or explicit "soft").
		const nextSoft = mode === "soft" ? true : !this.#state.enginePaused;
		const res = setPauseMode(this.#state, {
			enginePaused: nextSoft,
			globalPause: nextSoft ? this.#state.globalPause : false,
			pauseReason: nextSoft ? (reason ?? "Soft paused by operator.") : null,
		});
		const dispatch = nextSoft ? { nextState: res.nextState, slots: [], stageSpecs: [] } : this.#planReadyDispatches(res.nextState, now);
		const wakePlan = nextSoft ? { wake: false, nextState: dispatch.nextState } : planWakeForUnpresented(dispatch.nextState);
		const { stageSpecs } = dispatch;
		this.#commitDispatchPlan({ ...dispatch, nextState: wakePlan.nextState });
		this.#tailDispatch({
			persist: true,
			publish: true,
			stageSpecs,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			enginePaused: this.#state.enginePaused,
			globalPause: this.#state.globalPause,
			dispatched: stageSpecs.map((s) => s.cardId),
		});
	}

	onUserAbort(reason = "Aborted by user (Esc).") {
		return this.#triggerGlobalPause(reason, { emitBlocker: false, now: this.#now() });
	}

	#cancelSlots(state, reason, cardId = null) {
		const aborts = [];
		let cards = state.cards;
		for (const slot of this.#runningSlots.values()) {
			if (slot.cancelled || (cardId !== null && slot.cardId !== cardId)) continue;
			slot.cancelled = true;
			this.#delta.unsubscribe(slot.subscriberId);
			aborts.push({ controller: slot.controller, reason });
			// An interrupted run may have mutated the transcript even before admission.
			const index = cards.findIndex((card) => card.id === slot.cardId);
			const card = cards[index];
			if (!card) continue;
			const next = slot.stage === "qa" ? withQaCheckpoint(card, null, null, null) : { ...card };
			if (slot.stage === "devops") {
				delete next.devopsSessionRef;
				delete next.devopsContextManifest;
			}
			if (cards === state.cards) cards = cards.slice();
			cards[index] = next;
		}
		return { nextState: cards === state.cards ? state : { ...state, cards }, aborts };
	}

	#triggerGlobalPause(reason, { emitBlocker, now, state = this.#state, releasedKey = null, usage = null }) {
		const res = enterGlobalPause(state, { reason, emitBlocker, now });
		if (releasedKey) {
			const released = this.#runningSlots.get(releasedKey);
			this.#delta.unsubscribe(released.subscriberId);
			this.#runningSlots.delete(releasedKey);
		}
		if (usage) {
			this.#cardUsage.set(usage.cardId, usage.result.card);
			this.#modelDensity.set(usage.densityKey, usage.result.density);
		}
		const { nextState, aborts } = this.#cancelSlots(res.nextState, reason);
		this.#state = nextState;
		this.#tailDispatch({
			persist: true,
			publish: true,
			aborts,
		});
		return ok({
			globalPause: true,
			pauseReason: this.#state.pauseReason,
			affectedCardIds: res.affectedCardIds,
			triageItem: res.triageItem,
		});
	}

	// =========================================================================
	// Tool Commands (Steward / DevOps / QA)
	// =========================================================================

	executeTriageApply(params) {
		const now = this.#now();
		const res = applyTriageFlatMap(this.#state, {
			consume: params?.consume,
			emit: params?.emit ?? [],
			note: params?.note ?? null,
			now,
		});
		if (!res.ok) return res;
		const nextState = { ...res.nextState, cards: res.nextState.cards.map((card) => res.emitted.some((item) => item.id === card.id) && this.#ownerId ? { ...card, ownerId: this.#ownerId } : card) };
		const dispatch = this.#planReadyDispatches(nextState, now);
		const { stageSpecs } = dispatch;
		for (const card of res.emitted) this.#delta.subscribe("steward", card.id);
		this.#commitDispatchPlan(dispatch);
		this.#tailDispatch({
			persist: true,
			publish: true,
			stageSpecs,
		});
		return ok({
			consumed: res.consumed,
			emitted: res.emitted,
			dispatched: stageSpecs.map((s) => s.cardId),
			note: res.note,
		});
	}

	executeCancel(params) {
		const target = this.#state.cards.find((c) => c.id === params?.id);
		if (target?.ownerId && target.ownerId !== this.#ownerId) return failure("READ_ONLY", "Foreign card is read-only.");
		const now = this.#now();
		const res = cancelCard(this.#state, {
			id: params?.id,
			reason: params?.reason ?? null,
			now,
		});
		if (!res.ok) return res;
		const { nextState, aborts } = this.#cancelSlots(res.nextState, res.card.report, res.card.id);
		const dispatch = this.#planReadyDispatches(nextState, now);
		const { stageSpecs } = dispatch;
		this.#commitDispatchPlan(dispatch);
		this.#tailDispatch({
			persist: true,
			publish: true,
			stageSpecs,
			aborts,
		});
		return ok({ card: cloneCard(nextState.cards.find((card) => card.id === res.card.id)), wasInFlight: res.wasInFlight });
	}

	executeResurrect(params) {
		const id = trimOrNull(params?.id);
		const target = this.#state.cards.find((card) => card.id === id);
		if (target?.ownerId && target.ownerId !== this.#ownerId) return failure("READ_ONLY", "Foreign card is read-only.");
		let slot;
		for (const entry of this.#runningSlots.values()) if (entry.cardId === id) { slot = entry; break; }
		const now = this.#now();
		const res = resurrectCard(this.#state, { ...params, id, hasSlot: Boolean(slot), now });
		if (!res.ok) return res;
		const changed = this.#state !== res.nextState;
		const { nextState, aborts } = this.#cancelSlots(res.nextState, "KANBAN_RESURRECT", id);
		const dispatch = this.#planReadyDispatches(nextState, now);
		const { stageSpecs } = dispatch;
		this.#commitDispatchPlan(dispatch);
		this.#tailDispatch({ persist: changed || stageSpecs.length > 0, publish: true, stageSpecs, aborts });
		return ok({ card: cloneCard(nextState.cards.find((card) => card.id === id)), unchanged: res.unchanged, dispatched: stageSpecs.map((s) => s.cardId) });
	}

	executePropose(cardId, epoch, params) {
		const now = this.#now();
		const res = enqueueSideProposals(this.#state, {
			cardId,
			epoch,
			items: params?.items,
			now,
		});
		if (!res.ok) return res;
		const wakePlan = planWakeForUnpresented(res.nextState);
		this.#state = wakePlan.nextState;
		this.#tailDispatch({
			persist: true,
			publish: true,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			triageIds: res.triageItems.map((item) => item.id),
			items: res.triageItems,
		});
	}

	reconcileDevOpsGoal(cardId, epoch, outcome, deliverable) {
		const now = this.#now();
		const res = applyGoalOutcome(this.#state, {
			cardId,
			epoch,
			outcome,
			deliverable,
			now,
		});
		return this.#commitTerminal(cardId, epoch, res);
	}

	executeVerdict(cardId, epoch, decision, deliverable) {
		const now = this.#now();
		const res = applyVerdict(this.#state, {
			cardId,
			epoch,
			decision,
			deliverable,
			now,
		});
		return this.#commitTerminal(cardId, epoch, res);
	}

	#commitTerminal(cardId, epoch, res) {
		if (!res.ok) return res;
		const slot = this.#runningSlots.get(slotKeyOf(cardId, epoch));
		const wakePlan = planWakeForUnpresented(res.nextState);
		if (slot) slot.terminalCommitted = true;
		if (slot) this.#delta.unsubscribe(slot.subscriberId);
		this.#state = wakePlan.nextState;
		this.#tailDispatch({
			persist: true,
			publish: true,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			card: res.card,
			triageItem: res.triageItem,
			stopLoop: true,
		});
	}

	// =========================================================================
	// Ticket Reconcilers (Never onXxx entrypoints; called by async tickets)
	// =========================================================================

	claimWakeBatch(wakeEpoch, { nudge = false } = {}) {
		const res = claimUnpresentedBatch(this.#state, wakeEpoch);
		if (!res.ok) {
			this.#state = res.nextState;
			this.#tailDispatch({ publish: true });
			return ok({ claimed: false, items: [], itemIds: [], prompt: null });
		}
		const prompt = buildStewardWakePrompt(res.items, this.#summaryProjection(res.nextState), { nudge });
		this.#state = res.nextState;
		this.#tailDispatch({ persist: true, publish: true });
		return ok({
			claimed: true,
			items: res.items,
			itemIds: res.itemIds,
			prompt,
		});
	}

	reconcileWakeFailure(wakeEpoch, itemIds = []) {
		this.#state = reconcileWakeFailure(this.#state, wakeEpoch, itemIds);
		this.#tailDispatch({ persist: itemIds.length > 0, publish: true });
		return ok({ stewardState: this.#state.steward.state });
	}

	reconcileContextManifest(cardId, epoch, role, manifest, cursor, ref) {
		const slot = this.#runningSlots.get(slotKeyOf(cardId, epoch));
		if (!slot || slot.cancelled || slot.stage !== role) return;
		const card = this.#state.cards.find((entry) => entry.id === cardId && entry.epoch === epoch);
		if (!card) return;
		let next;
		if (role === "qa") {
			next = withQaCheckpoint(card, manifest, cursor, ref);
			if (JSON.stringify(card.qaContextManifest) === JSON.stringify(next.qaContextManifest) &&
				JSON.stringify(card.qaChronicleCursor) === JSON.stringify(next.qaChronicleCursor) &&
				JSON.stringify(card.qaSessionRef) === JSON.stringify(next.qaSessionRef)) return;
		} else {
			if (JSON.stringify(card.devopsContextManifest) === JSON.stringify(manifest ?? undefined)) return;
			next = { ...card };
			if (manifest) next.devopsContextManifest = { ...manifest };
			else delete next.devopsContextManifest;
		}
		this.#state = { ...this.#state, revision: this.#state.revision + 1, cards: this.#state.cards.map((entry) => entry === card ? next : entry) };
		this.#tailDispatch({ persist: true });
	}

	reconcileDevOpsSessionRef(cardId, epoch, ref) {
		const slot = this.#runningSlots.get(slotKeyOf(cardId, epoch));
		if (!slot || slot.cancelled || slot.stage !== "devops") return;
		const card = this.#state.cards.find((entry) => entry.id === cardId && entry.epoch === epoch);
		if (!card || (!ref && !card.devopsSessionRef)) return;
		const next = { ...card };
		if (ref) next.devopsSessionRef = { ...ref };
		else delete next.devopsSessionRef;
		this.#state = { ...this.#state, revision: this.#state.revision + 1, cards: this.#state.cards.map((entry) => entry === card ? next : entry) };
		this.#tailDispatch({ persist: true });
	}

	reconcileStage(cardId, epoch, stage, rawResult = {}) {
		const now = this.#now();
		const key = slotKeyOf(cardId, epoch);
		const slot = this.#runningSlots.get(key);
		if (slot?.stage !== stage) return ok({ released: false, dispatched: [] });
		const resultPlan = stage === "devops" ? this.#planDevOpsResult(this.#state, cardId, epoch, slot, rawResult, now) : { state: this.#state, usage: null };
		let nextState = resultPlan.state;
		let persisted = nextState !== this.#state;

		const sessionErr = extractSessionError(rawResult);
		// Usage-limit circuit breaker fires even if the stage exited with a swallowed error.
		if (!slot.cancelled && !slot.terminalCommitted && sessionErr && isUsageLimitError(sessionErr)) {
			return this.#triggerGlobalPause(`Provider usage limit detected: ${sessionErr}`, {
				emitBlocker: true,
				now, state: nextState, releasedKey: key, usage: resultPlan.usage,
			});
		}

		if (!slot.terminalCommitted && !slot.cancelled) {
			const reconciled = reconcileAbnormalExit(nextState, {
				cardId,
				epoch,
				stage,
				outcome: {
					ok: Boolean(rawResult?.ok),
					aborted: Boolean(rawResult?.aborted),
					text: rawResult?.text ?? null,
					error: sessionErr,
					deliverable: rawResult?.deliverable,
				},
				now,
			});
			nextState = reconciled.nextState;
			persisted ||= !reconciled.stale;
		}

		const remainingSlots = new Map(this.#runningSlots);
		remainingSlots.delete(key);
		const dispatch = this.#planReadyDispatches(nextState, now, remainingSlots);
		const wakePlan = planWakeForUnpresented(dispatch.nextState);
		const { stageSpecs } = dispatch;
		this.#delta.unsubscribe(slot.subscriberId);
		this.#runningSlots.delete(key);
		if (resultPlan.usage) {
			this.#cardUsage.set(resultPlan.usage.cardId, resultPlan.usage.result.card);
			this.#modelDensity.set(resultPlan.usage.densityKey, resultPlan.usage.result.density);
		}
		this.#commitDispatchPlan({ ...dispatch, nextState: wakePlan.nextState });

		this.#tailDispatch({
			persist: persisted || stageSpecs.length > 0,
			publish: true,
			stageSpecs,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			released: true,
			dispatched: stageSpecs.map((s) => s.cardId),
		});
	}
}
