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
	cancelCard,
	createInitialBoardState,
	enqueueSideProposals,
	enqueueUserPrompt,
	enterGlobalPause,
	finishWorker,
	reconcileAbnormalExit,
	setPauseMode,
} from "./domain/card-fsm.mjs";
import { applyUsageSample, summarizeContextUsage } from "./domain/context-usage.mjs";
import { deserializeBoard, serializeBoard } from "./domain/board-codec.mjs";
import {
	cloneCard,
	cloneTriageItem,
	failure,
	ok,
	trimOrNull,
} from "./domain/primitives.mjs";
import {
	buildStewardWakePrompt,
	buildVerifierPrompt,
	buildWorkerPrompt,
} from "./domain/prompts.mjs";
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
	#isInteractive;
	// Domain-level cooperative cancellation handles (AGENTS.md §2.2), keyed by `${cardId}:${epoch}`.
	#runningSlots = new Map();
	// Measured context usage (in-memory only): per card, and per-model density.
	#cardUsage = new Map();
	#modelDensity = new Map();

	constructor({
		tickets,
		limits = null,
		clock = () => Date.now(),
		isInteractive = () => true,
	} = {}) {
		assertTickets(tickets);
		this.#tickets = Object.freeze({ ...tickets });
		this.#clock = typeof clock === "function" ? clock : () => Date.now();
		this.#limitsOverride = limits;
		this.#isInteractive = typeof isInteractive === "function" ? isInteractive : () => true;
		this.#state = createInitialBoardState(limits ?? {});
	}

	#cardUsageField(cardId) {
		const usage = summarizeContextUsage(this.#cardUsage.get(cardId));
		return usage ? { contextUsage: usage } : {};
	}

	#boardContextUsage() {
		let peak = null;
		for (const cardId of this.#cardUsage.keys()) {
			const usage = summarizeContextUsage(this.#cardUsage.get(cardId));
			if (usage && (!peak || usage.tokens > peak.tokens)) peak = { ...usage, cardId };
		}
		return peak;
	}

	#boardUsageField() {
		const usage = this.#boardContextUsage();
		return usage ? { contextUsage: usage } : {};
	}

	// Update measured usage under the epoch fence: only the live (uncancelled)
	// slot of the current epoch, or a card still at that epoch, may write usage.
	#recordUsage(cardId, epoch, slot, rawResult) {
		if (!rawResult || typeof rawResult !== "object" || !rawResult.usage) return;
		if (slot?.cancelled) return;
		const card = this.#state.cards.find((entry) => entry.id === cardId);
		if (!card || (!slot && card.epoch !== epoch)) return;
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
			now: this.#now(),
		});
		if (!result) return;
		this.#cardUsage.set(cardId, result.card);
		this.#modelDensity.set(densityKey, result.density);
	}

	#now() {
		return this.#clock();
	}

	#runningCardIds() {
		const ids = new Set();
		for (const slot of this.#runningSlots.values()) ids.add(slot.cardId);
		return ids;
	}

	#summaryProjection(state = this.#state) {
		const counts = {
			triage: state.triage.length,
			todo: 0,
			inProgress: 0,
			inReview: 0,
			done: 0,
			yielded: 0,
			blocked: 0,
			cancelled: 0,
		};
		const activeCards = [];
		for (const card of state.cards) {
			if (card.column === "todo") {
				counts.todo += 1;
				activeCards.push({
					...this.#cardUsageField(card.id),
					id: card.id,
					column: card.column,
					title: card.title,
					scope: [...card.scope],
					revisions: card.revisions,
					gen: card.gen,
				});
			} else if (card.column === "in-progress") {
				counts.inProgress += 1;
				activeCards.push({
					...this.#cardUsageField(card.id),
					id: card.id,
					column: card.column,
					title: card.title,
					scope: [...card.scope],
					revisions: card.revisions,
					gen: card.gen,
				});
			} else if (card.column === "in-review") {
				counts.inReview += 1;
				activeCards.push({
					...this.#cardUsageField(card.id),
					id: card.id,
					column: card.column,
					title: card.title,
					scope: [...card.scope],
					revisions: card.revisions,
					gen: card.gen,
				});
			} else if (card.column === "done") counts.done += 1;
			else if (card.column === "yielded") counts.yielded += 1;
			else if (card.column === "blocked") counts.blocked += 1;
			else if (card.column === "cancelled") counts.cancelled += 1;
		}
		return {
			revision: state.revision,
			counts,
			activeCards,
			turnCardsEmitted: state.turnCardsEmitted,
			limits: { ...state.limits },
			enginePaused: state.enginePaused,
			globalPause: state.globalPause,
			pauseReason: state.pauseReason,
			stewardState: state.steward.state,
			awaitingUser: state.steward.awaitingUser,
			runningCount: this.#runningSlots.size,
			...this.#boardUsageField(),
			active: isBoardActive(state),
		};
	}

	/**
	 * Compute + Commit ready stage dispatches, returning the StageSpecs to launch
	 * strictly at the tail of the caller.
	 */
	#commitReadyDispatches(now) {
		const dispatches = selectDispatches(this.#state, this.#runningCardIds());
		if (dispatches.length === 0) return [];
		const committed = commitDispatches(this.#state, dispatches, now);
		this.#state = committed.nextState;
		const summary = this.#summaryProjection(this.#state);
		const stageSpecs = [];
		for (const launch of committed.launches) {
			const controller = new AbortController();
			const key = slotKeyOf(launch.card.id, launch.epoch);
			this.#runningSlots.set(key, {
				slotKey: key,
				cardId: launch.card.id,
				stage: launch.stage,
				epoch: launch.epoch,
				controller,
				terminalCommitted: false,
				cancelled: false,
			});
			const isVerify = launch.stage === "verify";
			const prompt = isVerify
				? buildVerifierPrompt(launch.card, summary)
				: buildWorkerPrompt(launch.card, summary);
			stageSpecs.push({
				id: `${launch.card.id}:${launch.stage}#${launch.epoch}`,
				cardId: launch.card.id,
				stage: launch.stage,
				role: isVerify ? "verifier" : "worker",
				epoch: launch.epoch,
				label: `[${launch.card.id}] ${isVerify ? "Verify" : "Work"}: ${launch.card.title}`,
				prompt,
				readOnly: isVerify,
				model: isVerify ? (launch.card.verifierModel ?? launch.card.model) : launch.card.model,
				signal: controller.signal,
				timeoutMs: this.#state.limits.cardTimeoutMs,
			});
		}
		return stageSpecs;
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
	} = {}) {
		const hold = shouldHoldRun(this.#state, {
			interactive: this.#isInteractive(),
			runningCount: this.#runningSlots.size,
		});
		const revision = this.#state.revision;
		const snapshot = publish ? this.snapshot() : null;

		for (const item of aborts) {
			try {
				item.controller.abort(item.reason);
			} catch {
				// Abort listener errors must not disrupt other cancellations.
			}
		}
		this.#tickets.syncRunHold(hold);
		if (persist) this.#tickets.persistBoard(revision);
		if (publish) this.#tickets.publishBoard(snapshot);
		for (const spec of stageSpecs) {
			this.#tickets.runStage(spec);
		}
		if (wake) {
			this.#tickets.wakeSteward(wake);
		}
	}

	// =========================================================================
	// Read-only Views & Serialization
	// =========================================================================

	revision() {
		return this.#state.revision;
	}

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
			turnCardsEmitted: this.#state.turnCardsEmitted,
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
		if (!id) return failure("INVALID_ID", "kanban_card requires a non-empty id.");
		const card = this.#state.cards.find((entry) => entry.id === id);
		if (card) return ok({ entity: "card", card: { ...cloneCard(card), ...this.#cardUsageField(card.id) } });
		const triage = this.#state.triage.find((entry) => entry.id === id);
		if (triage) return ok({ entity: "triage", triage: cloneTriageItem(triage) });
		return failure("NOT_FOUND", `No card or triage item found with id "${id}".`);
	}

	// =========================================================================
	// Persistence Restore
	// =========================================================================

	restore(rawBoard) {
		const now = this.#now();
		const res = deserializeBoard(rawBoard, {
			limitsOverride: this.#limitsOverride,
			now,
		});
		if (!res.ok) return res;
		// Compute & Commit
		this.#state = res.state;
		const stageSpecs = this.#commitReadyDispatches(now);
		const wakePlan = planWakeForUnpresented(this.#state);
		this.#state = wakePlan.nextState;

		// Tail-Dispatch
		this.#tailDispatch({
			persist: res.recoveredCardIds.length > 0 || stageSpecs.length > 0,
			publish: true,
			stageSpecs,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			recoveredCardIds: res.recoveredCardIds,
			dispatched: stageSpecs.map((s) => s.cardId),
		});
	}

	// =========================================================================
	// Event Gatekeepers (External Host Events -> 0/1/N Tickets)
	// =========================================================================

	onUserPrompt(text) {
		const now = this.#now();
		const res = enqueueUserPrompt(this.#state, text, now);
		if (!res.ok) return res;
		this.#state = res.nextState;
		this.#tailDispatch({ persist: true, publish: true });
		return ok({ triageItem: res.triageItem });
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
		this.#state = endPlan.nextState;
		const stageSpecs = this.#commitReadyDispatches(now);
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
			this.#state = res.nextState;
			const stageSpecs = this.#commitReadyDispatches(now);
			const wakePlan = planWakeForUnpresented(this.#state);
			this.#state = wakePlan.nextState;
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
		this.#state = res.nextState;
		const stageSpecs = nextSoft ? [] : this.#commitReadyDispatches(now);
		const wakePlan = nextSoft ? { wake: false, nextState: this.#state } : planWakeForUnpresented(this.#state);
		this.#state = wakePlan.nextState;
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

	#triggerGlobalPause(reason, { emitBlocker, now }) {
		const res = enterGlobalPause(this.#state, { reason, emitBlocker, now });
		this.#state = res.nextState;
		const aborts = [];
		for (const slot of this.#runningSlots.values()) {
			slot.cancelled = true;
			aborts.push({ controller: slot.controller, reason });
		}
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
	// Tool Commands (Steward / Worker / Verifier)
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
		this.#state = res.nextState;
		const stageSpecs = this.#commitReadyDispatches(now);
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
		const now = this.#now();
		const res = cancelCard(this.#state, {
			id: params?.id,
			reason: params?.reason ?? null,
			now,
		});
		if (!res.ok) return res;
		this.#state = res.nextState;
		const aborts = [];
		for (const slot of this.#runningSlots.values()) {
			if (slot.cardId === res.card.id) {
				slot.cancelled = true;
				aborts.push({ controller: slot.controller, reason: res.card.report });
			}
		}
		const stageSpecs = this.#commitReadyDispatches(now);
		this.#tailDispatch({
			persist: true,
			publish: true,
			stageSpecs,
			aborts,
		});
		return ok({ card: res.card, wasInFlight: res.wasInFlight });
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
		this.#state = res.nextState;
		const wakePlan = planWakeForUnpresented(this.#state);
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

	executeFinish(cardId, epoch, params) {
		const now = this.#now();
		const res = finishWorker(this.#state, {
			cardId,
			epoch,
			status: params?.status,
			report: params?.report,
			now,
		});
		if (!res.ok) return res;
		this.#state = res.nextState;
		const slot = this.#runningSlots.get(slotKeyOf(cardId, epoch));
		if (slot) slot.terminalCommitted = true;

		const wakePlan = planWakeForUnpresented(this.#state);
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

	executeVerdict(cardId, epoch, params) {
		const now = this.#now();
		const res = applyVerdict(this.#state, {
			cardId,
			epoch,
			decision: params?.decision,
			report: params?.report,
			now,
		});
		if (!res.ok) return res;
		this.#state = res.nextState;
		const slot = this.#runningSlots.get(slotKeyOf(cardId, epoch));
		if (slot) slot.terminalCommitted = true;

		const wakePlan = planWakeForUnpresented(this.#state);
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
		this.#state = res.nextState;
		if (!res.ok) {
			this.#tailDispatch({ publish: true });
			return ok({ claimed: false, items: [], itemIds: [], prompt: null });
		}
		const prompt = buildStewardWakePrompt(res.items, this.#summaryProjection(this.#state), { nudge });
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

	reconcileStage(cardId, epoch, stage, rawResult = {}) {
		const now = this.#now();
		const key = slotKeyOf(cardId, epoch);
		const slot = this.#runningSlots.get(key) ?? null;
		this.#runningSlots.delete(key);

		this.#recordUsage(cardId, epoch, slot, rawResult);

		const timedOut = rawResult?.timedOut === true;
		const sessionErr = timedOut ? null : extractSessionError(rawResult);
		// Usage-limit circuit breaker fires even if the stage exited with a swallowed error.
		if (!slot?.cancelled && sessionErr && isUsageLimitError(sessionErr)) {
			return this.#triggerGlobalPause(`Provider usage limit detected: ${sessionErr}`, {
				emitBlocker: true,
				now,
			});
		}

		let persisted = false;
		if (!slot?.terminalCommitted && !slot?.cancelled) {
			const reconciled = reconcileAbnormalExit(this.#state, {
				cardId,
				epoch,
				stage,
				outcome: {
					ok: Boolean(rawResult?.ok),
					aborted: Boolean(rawResult?.aborted),
					text: rawResult?.text ?? null,
					error: sessionErr,
					timedOut,
					timeoutMs: rawResult?.timeoutMs,
				},
				now,
			});
			this.#state = reconciled.nextState;
			persisted = !reconciled.stale;
		}

		const stageSpecs = this.#commitReadyDispatches(now);
		const wakePlan = planWakeForUnpresented(this.#state);
		this.#state = wakePlan.nextState;

		this.#tailDispatch({
			persist: persisted || stageSpecs.length > 0,
			publish: true,
			stageSpecs,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			released: Boolean(slot),
			dispatched: stageSpecs.map((s) => s.cardId),
		});
	}
}
