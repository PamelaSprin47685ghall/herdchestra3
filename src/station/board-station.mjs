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
	finishDevOps,
	reconcileAbnormalExit,
	resurrectCard,
	setPauseMode,
} from "./domain/card-fsm.mjs";
import { applyUsageSample, summarizeContextUsage } from "./domain/context-usage.mjs";
import { deserializeBoard, serializeBoard } from "./domain/board-codec.mjs";
import { KanbanDelta } from "./domain/kanban-delta.mjs";
import { renderYamlView } from "./domain/yaml-view.mjs";
import { applyKanbanEdit, parseKanbanUri, parseKanbanWrite, renderKanbanDocument } from "./domain/kanban-document.mjs";
import {
	cloneCard,
	cloneTriageItem,
	failure,
	ok,
	timeAppraisal,
	trimOrNull,
} from "./domain/primitives.mjs";
import {
	buildStewardWakePrompt,
	buildQaPrompt,
	buildDevOpsPrompt,
	buildDevOpsResumePrompt,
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
	// Raw context measurements and per-model density; summaries persist on cards.
	#cardUsage = new Map();
	#modelDensity = new Map();
	#delta = new KanbanDelta();
	#deltaState;
	#ownerId;
	#onDelta;
	#canDeliverDelta;

	constructor({
		tickets,
		limits = null,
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
		this.#isInteractive = typeof isInteractive === "function" ? isInteractive : () => true;
		this.#state = createInitialBoardState(limits ?? {});
		this.#ownerId = ownerId;
		this.#onDelta = onDelta;
		this.#canDeliverDelta = canDeliverDelta;
		this.#deltaState = this.#state;
		this.#delta.subscribe("steward", "index");
	}

	#boardContextUsage() {
		let peak = null;
		for (const { id: cardId, contextUsage: usage } of this.#state.cards) {
			if (usage && (!peak || usage.tokens > peak.tokens)) peak = { ...usage, cardId };
		}
		return peak;
	}

	#boardUsageField() {
		const usage = this.#boardContextUsage();
		return usage ? { contextUsage: usage } : {};
	}

	// A terminal tool advances the epoch before its own stage releases the slot.
	#recordDevOpsResult(cardId, epoch, slot, rawResult) {
		if (slot.cancelled) return false;
		const card = this.#state.cards.find((entry) => entry.id === cardId);
		if (!card || card.epoch !== epoch + Number(slot.terminalCommitted)) return false;
		const contextUsage = this.#measureUsage(card, rawResult);
		const sessionRef = rawResult?.sessionRef;
		const invalidateRef = rawResult?.sessionResumed === false && !sessionRef && card.devopsSessionRef;
		if (!contextUsage && !sessionRef && !invalidateRef) return false;
		const next = { ...card, ...(contextUsage ? { contextUsage } : {}) };
		if (sessionRef) next.devopsSessionRef = { ...sessionRef };
		else if (invalidateRef) delete next.devopsSessionRef;
		this.#state = { ...this.#state, revision: this.#state.revision + 1, cards: this.#state.cards.map((entry) => entry === card ? next : entry) };
		return true;
	}

	#measureUsage(card, rawResult) {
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
			now: this.#now(),
		});
		if (!result) return null;
		this.#cardUsage.set(cardId, result.card);
		this.#modelDensity.set(densityKey, result.density);
		return summarizeContextUsage(result.card);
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
					...(card.contextUsage ? { contextUsage: { ...card.contextUsage } } : {}),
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
					...(card.contextUsage ? { contextUsage: { ...card.contextUsage } } : {}),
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
					...(card.contextUsage ? { contextUsage: { ...card.contextUsage } } : {}),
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
			resurrectionsThisTurn: state.resurrectionsThisTurn,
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
		const dispatches = selectDispatches(this.#state, this.#runningCardIds(), this.#ownerId);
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
			this.#delta.subscribe(`${launch.card.id}:${launch.stage}#${launch.epoch}`, launch.card.id);
			const isQa = launch.stage === "qa";
			const resume = isQa ? null : launch.pendingResume;
			const resumePrompt = buildDevOpsResumePrompt(launch.card.id, resume, launch.pendingDevopsEdits);
			const prompt = isQa ? buildQaPrompt(launch.card, summary) : [
				buildDevOpsPrompt(launch.card, summary),
				resume?.kind !== "qa-revise" && buildDevOpsResumePrompt(launch.card.id, resume, null),
			].filter(Boolean).join("\n\n");
			stageSpecs.push({
				id: `${launch.card.id}:${launch.stage}#${launch.epoch}`,
				cardId: launch.card.id,
				stage: launch.stage,
				role: isQa ? "qa" : "devops",
				epoch: launch.epoch,
				label: `[${launch.card.id}] ${isQa ? "QA" : "DevOps"}: ${launch.card.title}`,
				prompt,
				resumePrompt,
				sessionRef: isQa ? null : launch.card.devopsSessionRef ?? null,
				allowResume: Boolean(resumePrompt && launch.card.devopsSessionRef),
				readOnly: isQa,
				model: isQa ? (launch.card.qaModel ?? launch.card.model) : launch.card.model,
				signal: controller.signal,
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
		const previous = this.#deltaState;
		if (previous !== this.#state) {
			const before = new Map([...previous.cards, ...previous.triage].map((item) => [item.id, item]));
			const after = new Map([...this.#state.cards, ...this.#state.triage].map((item) => [item.id, item]));
			for (const id of new Set([...before.keys(), ...after.keys()])) {
				const a = before.get(id), b = after.get(id);
				if (a === b) continue;
				const changes = {};
				for (const key of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
					if (key === "pendingDevopsEdits" || key === "pendingResume" || key === "devopsSessionRef" || key === "lastResurrection") continue;
					if (JSON.stringify(a?.[key]) !== JSON.stringify(b?.[key])) {
						const value = b?.[key];
						changes[key] = !a || !b ? true : typeof value === "string" ? value.slice(0, 160) : Array.isArray(value) ? `${value.length} items` : value ?? null;
					}
				}
				if (Object.keys(changes).length) this.#delta.append(revision, id, !a ? "created" : !b ? "removed" : "updated", changes);
			}
			if (previous.revision !== revision) this.#delta.append(revision, "index", "updated", { revision: true });
			this.#deltaState = this.#state;
		}
		const deliveries = this.#onDelta ? this.#delta.deliveries(this.#canDeliverDelta) : [];
		if (deliveries.length) this.#onDelta(deliveries);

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

	subscribe(subscriberId, entity) { this.#delta.subscribe(subscriberId, entity); return ok({}); }
	unsubscribe(subscriberId) { this.#delta.unsubscribe(subscriberId); return ok({}); }
	markNeedsFullResync(subscriberId) { this.#delta.markNeedsFullResync(subscriberId); }
	drainDeltas(subscriberId) {
		const result = this.#delta.drain(subscriberId);
		if (Array.isArray(result)) return result;
		const entities = this.#delta.entities(subscriberId);
		const items = [...this.#state.cards, ...this.#state.triage];
		const encoder = new TextEncoder();
		const digest = (item) => {
			let title = "";
			for (const char of String(item.title).replace(/\s+/g, " ")) {
				if (encoder.encode(title + char).length > 64) break;
				title += char;
			}
			return `${item.id} ${item.column ?? item.kind} — ${title}`;
		};
		const baseline = { revision: this.#state.revision, counts: this.#summaryProjection().counts, index: [], subscribed: [], omitted: items.length };
		const fits = () => encoder.encode(renderYamlView(baseline)).length <= 2048;
		for (const item of items.filter((entry) => entities.includes(entry.id)).slice(0, 6)) {
			baseline.subscribed.push(digest(item));
			if (!fits()) baseline.subscribed.pop();
		}
		for (const item of items.slice(0, 12)) {
			baseline.index.push(`kanban://${item.id} ${digest(item)}`);
			baseline.omitted = items.length - baseline.index.length;
			if (!fits()) { baseline.index.pop(); baseline.omitted = items.length - baseline.index.length; break; }
		}
		return { ...result, baseline: renderYamlView(baseline) };
	}
	readKanban(uri, options = {}) {
		const result = renderKanbanDocument(this.#state, uri, options);
		if (result.ok && options.subscriberId) this.#delta.subscribe(options.subscriberId, result.entity);
		return result;
	}
	writeKanban(uri, content, options = {}) {
		const parsed = parseKanbanUri(uri);
		if (!parsed.ok) return parsed;
		if (!parsed.entity.startsWith("K-") || parsed.section) return failure("READ_ONLY", "Only whole card documents can be written.");
		if (options.role !== "steward") return failure("ROLE_FORBIDDEN", "Use kanban_propose to request a card revision.");
		if (options.baseRevision !== undefined && options.baseRevision !== this.#state.revision) return failure("REVISION_CONFLICT", "Board revision changed.");
		const card = this.#state.cards.find((c) => c.id === parsed.entity);
		if (!card) return failure("NOT_FOUND", "Card not found.");
		if (card.ownerId && card.ownerId !== this.#ownerId) return failure("READ_ONLY", "Foreign card is read-only.");
		const current = renderKanbanDocument(this.#state, uri);
		const before = parseKanbanWrite(current.content), after = parseKanbanWrite(content);
		if (!after.ok) return after;
		for (const key of ["id", "metadata", "devopsReport", "lastFeedback", "report"]) if (before[key] !== after[key]) return failure("READ_ONLY", "Lifecycle fields are read-only.");
		const next = { ...card, estimatedMinutes: after.estimatedMinutes, title: after.title, mission: after.mission, guards: after.guards, checks: after.checks, scope: after.scope, note: after.note || null, updatedAt: this.#now() };
		let journal;
		for (const key of ["title", "mission", "guards", "checks", "scope", "note", "estimatedMinutes"]) {
			if (JSON.stringify(next[key]) === JSON.stringify(card[key])) continue;
			const field = key === "note" ? "notes" : key;
			journal ??= { ...card.pendingDevopsEdits };
			const original = journal[field] ? journal[field].before : card[key];
			if (JSON.stringify(original) === JSON.stringify(next[key])) delete journal[field];
			else journal[field] = { before: original, after: next[key] };
		}
		if (journal) {
			if (Object.keys(journal).length) next.pendingDevopsEdits = journal;
			else delete next.pendingDevopsEdits;
		}
		this.#state = { ...this.#state, revision: this.#state.revision + 1, cards: this.#state.cards.map((c) => c.id === card.id ? next : c) };
		this.#delta.subscribe(options.subscriberId ?? "steward", card.id);
		this.#tailDispatch({ persist: true, publish: true });
		return ok({ id: card.id, revision: this.#state.revision });
	}
	editKanban(uri, edit = {}) {
		const parsed = parseKanbanUri(uri);
		if (!parsed.ok) return parsed;
		const whole = `kanban://${parsed.entity}`;
		const current = this.readKanban(whole);
		if (!current.ok) return current;
		const changed = applyKanbanEdit(current.content, { ...edit, section: parsed.section ?? edit.section });
		if (!changed.ok) return changed;
		return this.writeKanban(whole, changed.content, edit);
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
		for (const card of res.emitted) this.#delta.subscribe("steward", card.id);
		this.#state = { ...res.nextState, cards: res.nextState.cards.map((card) => res.emitted.some((item) => item.id === card.id) && this.#ownerId ? { ...card, ownerId: this.#ownerId } : card) };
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
		const target = this.#state.cards.find((c) => c.id === params?.id);
		if (target?.ownerId && target.ownerId !== this.#ownerId) return failure("READ_ONLY", "Foreign card is read-only.");
		const now = this.#now();
		const res = cancelCard(this.#state, {
			id: params?.id,
			reason: params?.reason ?? null,
			now,
		});
		if (!res.ok) return res;
		this.#state = res.nextState;
		for (const slot of this.#runningSlots.values()) if (slot.cardId === res.card.id) this.#delta.unsubscribe(`${slot.cardId}:${slot.stage}#${slot.epoch}`);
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
		this.#state = res.nextState;
		const aborts = [];
		if (slot && !slot.cancelled) {
			slot.cancelled = true;
			this.#delta.unsubscribe(`${slot.cardId}:${slot.stage}#${slot.epoch}`);
			aborts.push({ controller: slot.controller, reason: "KANBAN_RESURRECT" });
		}
		const stageSpecs = this.#commitReadyDispatches(now);
		this.#tailDispatch({ persist: changed || stageSpecs.length > 0, publish: true, stageSpecs, aborts });
		return ok({ card: res.card, unchanged: res.unchanged, dispatched: stageSpecs.map((s) => s.cardId) });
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
		const res = finishDevOps(this.#state, {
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
		if (slot) this.#delta.unsubscribe(`${cardId}:${slot.stage}#${epoch}`);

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
		if (slot) this.#delta.unsubscribe(`${cardId}:${slot.stage}#${epoch}`);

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
		this.#delta.unsubscribe(`${cardId}:${stage}#${epoch}`);
		this.#runningSlots.delete(key);

		let persisted = stage === "devops" && this.#recordDevOpsResult(cardId, epoch, slot, rawResult);

		const sessionErr = extractSessionError(rawResult);
		// Usage-limit circuit breaker fires even if the stage exited with a swallowed error.
		if (!slot.cancelled && sessionErr && isUsageLimitError(sessionErr)) {
			return this.#triggerGlobalPause(`Provider usage limit detected: ${sessionErr}`, {
				emitBlocker: true,
				now,
			});
		}

		if (!slot.terminalCommitted && !slot.cancelled) {
			const reconciled = reconcileAbnormalExit(this.#state, {
				cardId,
				epoch,
				stage,
				outcome: {
					ok: Boolean(rawResult?.ok),
					aborted: Boolean(rawResult?.aborted),
					text: rawResult?.text ?? null,
					error: sessionErr,
				},
				now,
			});
			this.#state = reconciled.nextState;
			persisted ||= !reconciled.stale;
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
			released: true,
			dispatched: stageSpecs.map((s) => s.cardId),
		});
	}
}
