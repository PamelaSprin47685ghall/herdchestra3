// TodoStation: the sole synchronous Rich Aggregate Root for Herdchestra 3.
//
// Ticket Station Method:
//   - Every method is a plain synchronous function (NO async/await).
//   - Every mutating method follows Compute -> Commit -> Tail-Dispatch.
//   - Zero host imports; all async side effects run through injected tickets.

import {
	hydrateFromJournal,
	serializeJournalEntry,
} from "./domain/board-codec.mjs";
import { planEffects, planWorkerSpec, projectSummary } from "./domain/board-planners.mjs";
import {
	ackAssumptions,
	appendUserFact,
	beginUserTurn,
	cancelWorkerOrTodo,
	createInitialBoardState,
	createTodoEntity,
	dispatchWorker,
	enqueueSideAssumption,
	enterGlobalPause,
	mutateEntityField,
	readEntityOrField,
	reconcileWorkerExit,
	resolveTodoDependSpec,
	resolveTodoKeySpec,
	resurrectWorker,
	setPauseMode,
} from "./domain/board-state.mjs";
import { applyUsageSample, summarizeContextUsage } from "./domain/context-usage.mjs";
import { computeFactCoverage } from "./domain/fact-coverage.mjs";
import {
	DEFAULT_MODEL,
	cloneAssumption,
	cloneFact,
	cloneTodo,
	cloneWorker,
	failure,
	normalizeModel,
	ok,
	parseEntityId,
	trimOrNull,
} from "./domain/primitives.mjs";
import { buildStewardSystemPrompt, buildStewardWakePrompt, CHINESE_REMINDER } from "./domain/prompts.mjs";
import { commitWorkerDispatches, selectWorkerDispatches } from "./domain/scheduler.mjs";
import {
	claimWakeSignals,
	computeUndeliveredFrontier,
	isBoardActive,
	markStewardActive,
	planWakeForSignals,
	reconcileStewardEnd,
	reconcileWakeFailure,
	shouldHoldRun,
} from "./domain/steward-wake.mjs";
import { computeClosure, computeReadyFrontier, unfinishedDepends } from "./domain/todo-dag.mjs";
import { TodoDelta } from "./domain/todo-delta.mjs";
import { resolveIdentity } from "./domain/tool-policy.mjs";
import { applyTextReplacement, parseTodoUri, validateWritePermission } from "./domain/uri-policy.mjs";
import { extractSessionError, isUsageLimitError } from "./domain/usage-limit.mjs";
import { projectEntityForYaml, renderClosureYaml, renderFactCreatedDelta, renderYamlView } from "./domain/yaml-view.mjs";

const REQUIRED_TICKETS = [
	"runWorker",
	"wakeSteward",
	"persistJournal",
	"syncRunHold",
	"publishBoard",
	"publishWorkerLog",
];

function assertTickets(tickets) {
	if (!tickets || typeof tickets !== "object") {
		throw new TypeError("TodoStation requires a tickets capability object.");
	}
	for (const name of REQUIRED_TICKETS) {
		if (typeof tickets[name] !== "function") {
			throw new TypeError(`TodoStation missing required ticket capability: ${name}`);
		}
	}
}

function slotKeyOf(workerId, epoch) {
	return `${workerId}:${epoch}`;
}

export class TodoStation {
	#state;
	#tickets;
	#clock;
	#limitsOverride;
	#chineseOverride;
	#defaultModel;
	#isInteractive;
	#runningSlots = new Map();
	#workerUsage = new Map();
	#modelDensity = new Map();
	#draftsBySession = new Map();
	#frontierDelivered = new Set();
	#delta = new TodoDelta();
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
		this.#chineseOverride = chinese;
		this.#defaultModel = defaultModel;
		this.#isInteractive = typeof isInteractive === "function" ? isInteractive : () => true;
		this.#state = { ...createInitialBoardState(limits ?? {}), chinese: chinese ?? true };
		this.#ownerId = ownerId;
		this.#onDelta = onDelta;
		this.#canDeliverDelta = canDeliverDelta;
		this.#deltaState = this.#state;
		this.#delta.subscribe("steward", "*");
	}

	#now() {
		return this.#clock();
	}

	#resolveDefaultModel() {
		const raw = typeof this.#defaultModel === "function" ? this.#defaultModel() : this.#defaultModel;
		return normalizeModel(raw) ?? DEFAULT_MODEL;
	}

	#boardContextUsage(state = this.#state) {
		let peak = null;
		for (const { id: workerId, contextUsage: usage } of state.workers) {
			if (usage && (!peak || usage.tokens > peak.tokens)) peak = { ...usage, workerId };
		}
		return peak;
	}

	#boardUsageField(state = this.#state) {
		const usage = this.#boardContextUsage(state);
		return usage ? { contextUsage: usage } : {};
	}

	#summaryProjection(state = this.#state) {
		return projectSummary(state, this.#runningSlots.size, this.#boardUsageField(state));
	}

	#draftBucket(sessionKey) {
		const key = typeof sessionKey === "string" && sessionKey ? sessionKey : "steward";
		let bucket = this.#draftsBySession.get(key);
		if (!bucket) {
			bucket = { pending: new Map(), committed: new Map() };
			this.#draftsBySession.set(key, bucket);
		}
		return bucket;
	}

	#measureUsage(worker, rawResult, now) {
		if (!rawResult?.usage) return null;
		const workerId = worker.id;
		const model =
			typeof rawResult.model === "string" && rawResult.model ? rawResult.model : (worker.model ?? null);
		const densityKey = model ?? "default";
		const result = applyUsageSample(this.#workerUsage.get(workerId), this.#modelDensity.get(densityKey), {
			usage: rawResult.usage,
			model,
			contextWindow: rawResult.contextWindow,
			header: rawResult.header,
			sentChars: rawResult.sentChars,
			pendingChars: rawResult.pendingChars,
			now,
		});
		return result ? { workerId, densityKey, result } : null;
	}

	#planWorkerResult(state, workerId, epoch, slot, rawResult, now) {
		if (slot.cancelled) return { state, usage: null };
		const worker = state.workers.find((w) => w.id === workerId);
		if (!worker || worker.epoch !== epoch) return { state, usage: null };
		const usage = this.#measureUsage(worker, rawResult, now);
		const contextUsage = usage && summarizeContextUsage(usage.result.card);
		const sessionRef = rawResult?.sessionRef;
		const invalidateRef = rawResult?.sessionResumed === false && !sessionRef && worker.sessionRef;
		if (!contextUsage && !sessionRef && !invalidateRef) return { state, usage };
		const next = { ...worker, ...(contextUsage ? { contextUsage } : {}) };
		if (sessionRef) next.sessionRef = { ...sessionRef };
		else if (invalidateRef) delete next.sessionRef;
		return {
			state: {
				...state,
				revision: state.revision + 1,
				workers: state.workers.map((entry) => (entry === worker ? next : entry)),
			},
			usage,
		};
	}

	#planReadyWorkers(state, now, runningSlots = this.#runningSlots) {
		const liveSlots = [...runningSlots.values()].filter((slot) => !slot.cancelled);
		const runningIds = new Set(liveSlots.map((slot) => slot.workerId));
		const dispatches = selectWorkerDispatches(state, runningIds, this.#ownerId);
		if (dispatches.length === 0) return { nextState: state, slots: [], workerSpecs: [] };
		const committed = commitWorkerDispatches(state, dispatches, now);
		const summary = projectSummary(committed.nextState, liveSlots.length + committed.launches.length, this.#boardUsageField(committed.nextState));
		const defaultModel = this.#resolveDefaultModel();
		const slots = committed.launches.map((launch) => {
			const controller = new AbortController();
			const spec = planWorkerSpec(launch, committed.nextState, summary, controller.signal, defaultModel);
			return { launch, controller, spec };
		});
		return { nextState: committed.nextState, slots, workerSpecs: slots.map(({ spec }) => spec) };
	}

	#commitWorkerPlan(plan) {
		this.#state = plan.nextState;
		// Prune any dispatched todos out of frontierDelivered so later pause/drop re-notifies.
		computeUndeliveredFrontier(this.#state, this.#frontierDelivered);
		for (const { launch, controller, spec } of plan.slots) {
			const key = slotKeyOf(launch.worker.id, launch.epoch);
			this.#runningSlots.set(key, {
				slotKey: key,
				workerId: launch.worker.id,
				epoch: launch.epoch,
				controller,
				subscriberId: spec.id,
				sideCoveredIds: new Set(),
				cancelled: false,
			});
			this.#delta.subscribeMany(spec.id, spec.closureEntityIds);
		}
	}

	#cancelSlots(state, reason, targetWorkerId = null) {
		const aborts = [];
		let workers = state.workers;
		for (const slot of this.#runningSlots.values()) {
			if (slot.cancelled || (targetWorkerId !== null && slot.workerId !== targetWorkerId)) continue;
			slot.cancelled = true;
			this.#delta.unsubscribe(slot.subscriberId);
			aborts.push({ controller: slot.controller, reason });
			const idx = workers.findIndex((w) => w.id === slot.workerId);
			const worker = workers[idx];
			if (!worker) continue;
			const next = { ...worker };
			delete next.sessionRef;
			delete next.contextManifest;
			if (workers === state.workers) workers = workers.slice();
			workers[idx] = next;
		}
		return { nextState: workers === state.workers ? state : { ...state, workers }, aborts };
	}

	#tailDispatch({
		persist = false,
		publish = false,
		workerSpecs = [],
		wake = null,
		aborts = [],
		logEvent = null,
	} = {}) {
		const plan = planEffects(this.#state, this.#deltaState, {
			interactive: this.#isInteractive(),
			runningCount: this.#runningSlots.size,
			persist,
			publish,
			snapshot: publish ? this.snapshot() : null,
			workerSpecs,
			wake,
			aborts,
		});
		for (const event of plan.deltas) {
			this.#delta.append(plan.revision, event.id, event.op, event.changes);
		}
		this.#deltaState = this.#state;
		for (const item of plan.aborts) {
			try {
				item.controller.abort(item.reason);
			} catch {
				// Ignore listener errors during cancellation.
			}
		}
		const deliveries = this.#onDelta ? this.#delta.deliveries(this.#canDeliverDelta) : [];
		if (deliveries.length > 0) this.#onDelta(deliveries);
		this.#tickets.syncRunHold(plan.hold);
		if (plan.persist) this.#requestJournalPersist(plan.revision);
		if (plan.publish) this.#tickets.publishBoard(plan.snapshot);
		if (logEvent) this.#tickets.publishWorkerLog(logEvent);
		for (const spec of plan.workerSpecs) this.#tickets.runWorker(spec);
		if (plan.wake) this.#tickets.wakeSteward(plan.wake);
	}

	#requestJournalPersist(revision) {
		this.#latestRequestedRev = Math.max(this.#latestRequestedRev, revision);
		if (this.#persistInFlight || this.#latestRequestedRev <= this.#lastPersistedRev) return;
		this.#persistInFlight = true;
		this.#tickets.persistJournal({
			revision: this.#state.revision,
			entry: this.serializedJournalEntry(),
		});
	}

	reconcileJournal({ revision, ok: succeeded }) {
		this.#persistInFlight = false;
		if (!succeeded) return;
		this.#lastPersistedRev = Math.max(this.#lastPersistedRev, revision);
		if (this.#latestRequestedRev > this.#lastPersistedRev) {
			this.#requestJournalPersist(this.#latestRequestedRev);
		}
	}

	recordWorkerLog(workerId, entry) {
		this.#tickets.publishWorkerLog({ workerId, entry: { t: this.#now(), ...entry } });
	}

	// =========================================================================
	// Read-only Views & Hydration
	// =========================================================================

	revision() {
		return this.#state.revision;
	}

	isStageActive(workerId, epoch) {
		const slot = this.#runningSlots.get(slotKeyOf(workerId, epoch));
		return Boolean(slot && !slot.cancelled);
	}

	subscribe(subscriberId, entity) {
		this.#delta.subscribe(subscriberId, entity);
		return ok({});
	}

	unsubscribe(subscriberId) {
		this.#delta.unsubscribe(subscriberId);
		return ok({});
	}

	markNeedsFullResync(subscriberId) {
		this.#delta.markNeedsFullResync(subscriberId);
	}

	drainDeltas(subscriberId) {
		const result = this.#delta.drain(subscriberId);
		if (Array.isArray(result)) return result;
		const entities = this.#delta.entities(subscriberId);
		const includeAll = entities.includes("*");
		const allItems = [...this.#state.facts, ...this.#state.todos, ...this.#state.assumptions];
		const visible = includeAll
			? allItems.slice(-16)
			: allItems.filter((item) => entities.includes(item.id)).slice(-16);
		const baselineMap = Object.fromEntries(
			visible.map((item) => [item.id, projectEntityForYaml(item, this.#state)]),
		);
		return {
			...result,
			baseline: renderYamlView({
				revision: this.#state.revision,
				counts: this.#summaryProjection().counts,
				entities: baselineMap,
			}),
		};
	}

	serializedJournalEntry() {
		return serializeJournalEntry(this.#state);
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

	stewardSystemPrompt() {
		return buildStewardSystemPrompt();
	}

	chineseReminder() {
		return this.#state.chinese ? CHINESE_REMINDER : "";
	}

	chineseCommand(args = "") {
		const words = String(args ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
		if (words[0] === "chinese") words.shift();
		const action = words[0] ?? "status";
		if (words.length > 1 || !["status", "on", "off", "toggle"].includes(action)) {
			return { ok: false, message: "Usage: /herd chinese [on|off|toggle|status]" };
		}
		const enabled = action === "toggle" ? !this.#state.chinese : action === "status" ? this.#state.chinese : action === "on";
		if (enabled !== this.#state.chinese) {
			this.#state = { ...this.#state, chinese: enabled, revision: this.#state.revision + 1 };
			this.#tailDispatch({ persist: true, publish: true });
		}
		return { ok: true, chinese: enabled, message: `chinese=${enabled ? "on" : "off"}` };
	}

	snapshot() {
		const summary = this.#summaryProjection(this.#state);
		const todoById = new Map(this.#state.todos.map((t) => [t.id, t]));
		const readySet = new Set(summary.readyFrontier);
		const workerByTodo = new Map();
		for (const w of this.#state.workers) {
			if (w.status !== "queued" && w.status !== "running") continue;
			for (const id of w.todos) if (id.startsWith("T-")) workerByTodo.set(id, w.id);
		}

		const facts = this.#state.facts.map((f) => {
			const cov = computeFactCoverage(f, this.#state.todos);
			return {
				...cloneFact(f),
				status: cov.status,
				covered: cov.covered,
				coverageRatio: cov.coverageRatio,
				totalNonWs: cov.totalNonWs,
				coveredNonWs: cov.coveredNonWs,
				coveringTodoIds: cov.coveringTodoIds,
				uncoveredSnippets: cov.uncoveredSnippets,
			};
		});

		const todos = this.#state.todos.map((t) => ({
			...cloneTodo(t),
			depend: unfinishedDepends(t, todoById),
			ready: readySet.has(t.id),
			inWorkerId: workerByTodo.get(t.id) ?? null,
		}));

		return {
			version: this.#state.version,
			revision: this.#state.revision,
			limits: { ...this.#state.limits },
			chinese: this.#state.chinese,
			turnTodosCreated: this.#state.turnTodosCreated,
			resurrectionsThisTurn: this.#state.resurrectionsThisTurn,
			enginePaused: this.#state.enginePaused,
			globalPause: this.#state.globalPause,
			pauseReason: this.#state.pauseReason,
			steward: { ...this.#state.steward },
			counts: summary.counts,
			readyFrontier: summary.readyFrontier,
			runningCount: this.#runningSlots.size,
			...this.#boardUsageField(),
			active: summary.active,
			facts,
			todos,
			assumptions: this.#state.assumptions.map(cloneAssumption),
			workers: this.#state.workers.map(cloneWorker),
		};
	}

	boardView() {
		const snap = this.snapshot();
		return ok({
			revision: snap.revision,
			counts: snap.counts,
			readyFrontier: snap.readyFrontier,
			turnTodosCreated: snap.turnTodosCreated,
			resurrectionsThisTurn: snap.resurrectionsThisTurn,
			limits: snap.limits,
			enginePaused: snap.enginePaused,
			globalPause: snap.globalPause,
			pauseReason: snap.pauseReason,
			runningCount: snap.runningCount,
			...(snap.contextUsage ? { contextUsage: snap.contextUsage } : {}),
			facts: snap.facts,
			todos: snap.todos,
			assumptions: snap.assumptions,
			workers: snap.workers,
		});
	}

	entityView(rawId) {
		const parsed = parseEntityId(rawId);
		if (!parsed) return failure("INVALID_ID", "Expected a valid F-xxx, T-xxx, A-xxx, or W-xxx ID.");
		const snap = this.snapshot();
		if (parsed.prefix === "F") {
			const fact = snap.facts.find((f) => f.id === parsed.id);
			return fact ? ok({ kind: "fact", entity: fact }) : failure("NOT_FOUND", `No Fact "${parsed.id}".`);
		}
		if (parsed.prefix === "T") {
			const todo = snap.todos.find((t) => t.id === parsed.id);
			return todo ? ok({ kind: "todo", entity: todo }) : failure("NOT_FOUND", `No Todo "${parsed.id}".`);
		}
		if (parsed.prefix === "A") {
			const assumption = snap.assumptions.find((a) => a.id === parsed.id);
			return assumption ? ok({ kind: "assumption", entity: assumption }) : failure("NOT_FOUND", `No Assumption "${parsed.id}".`);
		}
		const worker = snap.workers.find((w) => w.id === parsed.id);
		return worker ? ok({ kind: "worker", entity: worker }) : failure("NOT_FOUND", `No Worker "${parsed.id}".`);
	}

	hydrateFromBranch({ branchEntries = [], allEntries = [] } = {}) {
		const now = this.#now();
		const res = hydrateFromJournal({
			branchEntries,
			allEntries,
			limitsOverride: this.#limitsOverride,
			chineseOverride: this.#chineseOverride,
			now,
		});
		if (!res.ok) return res;
		const { aborts } = this.#cancelSlots(this.#state, "KANBAN_HYDRATE_SWITCH");
		this.#runningSlots.clear();
		this.#draftsBySession.clear();
		this.#state = res.state;
		this.#deltaState = this.#state;
		this.#frontierDelivered = new Set(computeReadyFrontier(this.#state));
		this.#lastPersistedRev = res.restored && res.recoveredWorkerIds.length === 0 ? this.#state.revision : -1;
		this.#latestRequestedRev = this.#lastPersistedRev;
		this.#tailDispatch({
			persist: res.recoveredWorkerIds.length > 0,
			publish: true,
			aborts,
		});
		return ok({
			restored: res.restored,
			recoveredWorkerIds: res.recoveredWorkerIds,
		});
	}

	// =========================================================================
	// `todo://` Virtual Filesystem Operations (read / write / edit)
	// =========================================================================

	readUri(rawUri, rawCaller = null) {
		const caller = resolveIdentity(rawCaller);
		if (caller.role !== "steward" && caller.role !== "worker") {
			return failure("ROLE_FORBIDDEN", `Role "${caller.role}" cannot read todo:// paths.`);
		}
		const parsed = parseTodoUri(rawUri);
		if (!parsed.ok) return parsed;
		const res = readEntityOrField(this.#state, parsed);
		if (!res.ok) return res;
		if (caller.subscriberId && res.entityId) {
			this.#delta.subscribe(caller.subscriberId, res.entityId);
		}
		return ok({
			uri: parsed.uri,
			entityId: res.entityId,
			field: parsed.field,
			text: res.text,
		});
	}

	writeUri(rawUri, content, rawCaller = null) {
		const caller = resolveIdentity(rawCaller);
		const parsed = parseTodoUri(rawUri);
		if (!parsed.ok) return parsed;

		let workerAssignedSet = null;
		if (caller.role === "worker") {
			const worker = this.#state.workers.find((w) => w.id === caller.workerId);
			if (!worker || worker.status !== "running" || (caller.epoch !== null && worker.epoch !== caller.epoch)) {
				return failure("WORKER_STALE", "This Worker stage is no longer active.");
			}
			workerAssignedSet = new Set(worker.todos);
		}

		const allowed = validateWritePermission(parsed, caller, workerAssignedSet);
		if (!allowed.ok) return allowed;

		const text = typeof content === "string" ? content : String(content ?? "");
		const now = this.#now();
		const bucket = this.#draftBucket(caller.sessionKey);

		if (parsed.kind === "draft") {
			const { draftKey, field } = parsed;
			// If this draftKey already committed in this session:
			// - writing /key starts a brand-new draft under the same slug;
			// - writing trailing /depend, /note, /source, or /value forwards to the committed Todo.
			if (bucket.committed.has(draftKey)) {
				if (field === "key") {
					bucket.committed.delete(draftKey);
				} else {
					const targetId = bucket.committed.get(draftKey);
					if (caller.role === "worker" && field !== "note" && field !== "depend" && field !== "source") {
						return failure("ROLE_FORBIDDEN", `Draft ${draftKey} already committed as ${targetId}; create a new draft slug.`);
					}
					return this.#applyEntityMutation(
						{ entityId: targetId, prefix: "T", field, value: text, now, bucket },
						caller,
					);
				}
			}

			const hadEntry = bucket.pending.has(draftKey);
			const prevFields = hadEntry ? { ...bucket.pending.get(draftKey) } : null;
			const nextFields = { ...(prevFields ?? {}), [field]: text };
			bucket.pending.set(draftKey, nextFields);

			const flushed = this.#flushDraftBucket(bucket, caller, now);
			if (!flushed.ok) {
				if (hadEntry) bucket.pending.set(draftKey, prevFields);
				else bucket.pending.delete(draftKey);
				return flushed;
			}

			if (flushed.committed.length === 0) {
				const missing = nextFields.key === undefined ? "/key" : nextFields.value === undefined ? "/value" : "referenced sibling drafts";
				return ok({
					staged: true,
					uri: parsed.uri,
					committed: [],
					newlyReady: [],
					text: `Staged ${parsed.uri} (awaiting ${missing}).`,
				});
			}

			return this.#finalizeUriMutation(flushed.nextState, caller, {
				committed: flushed.committed,
				uri: parsed.uri,
			});
		}

		return this.#applyEntityMutation(
			{ entityId: parsed.entityId, prefix: parsed.prefix, field: parsed.field, value: text, now, bucket },
			caller,
		);
	}

	editUri(rawUri, { oldString, newString, replaceAll = false } = {}, rawCaller = null) {
		const caller = resolveIdentity(rawCaller);
		const parsed = parseTodoUri(rawUri);
		if (!parsed.ok) return parsed;
		if (parsed.kind === "draft") {
			const bucket = this.#draftBucket(caller.sessionKey);
			if (bucket.committed.has(parsed.draftKey)) {
				const committedId = bucket.committed.get(parsed.draftKey);
				return this.editUri(`todo://${committedId}/${parsed.field}`, { oldString, newString, replaceAll }, caller);
			}
			const pending = bucket.pending.get(parsed.draftKey);
			if (!pending || pending[parsed.field] === undefined) {
				return failure("DRAFT_UNCOMMITTED", `Draft field "${parsed.uri}" has no text to edit yet.`);
			}
			const replaced = applyTextReplacement(pending[parsed.field], { oldString, newString, replaceAll });
			if (!replaced.ok) return replaced;
			return this.writeUri(rawUri, replaced.text, caller);
		}

		const readRes = readEntityOrField(this.#state, parsed);
		if (!readRes.ok) return readRes;
		const replaced = applyTextReplacement(readRes.text, { oldString, newString, replaceAll });
		if (!replaced.ok) return replaced;
		return this.writeUri(rawUri, replaced.text, caller);
	}

	#flushDraftBucket(bucket, caller, now) {
		let state = this.#state;
		const committed = [];
		let progressed = true;
		while (progressed) {
			progressed = false;
			for (const [draftKey, fields] of [...bucket.pending.entries()]) {
				if (fields.key === undefined || fields.value === undefined) continue;
				const keySpec = resolveTodoKeySpec(state, fields.key, fields.source ?? null, bucket);
				if (keySpec.status === "error") return keySpec.error;
				if (keySpec.status === "pending_draft") continue;

				const depSpec = resolveTodoDependSpec(state, fields.depend, bucket);
				if (depSpec.status === "error") return depSpec.error;
				if (depSpec.status === "pending_draft") continue;

				const created = createTodoEntity(state, {
					kind: keySpec.kind,
					sourceFactId: keySpec.sourceFactId,
					key: keySpec.key,
					value: fields.value,
					dependAll: depSpec.dependAll,
					note: fields.note ?? null,
					createdBy: caller.role === "worker" ? caller.workerId : "steward",
					now,
				});
				if (!created.ok) return created;
				state = created.nextState;
				bucket.pending.delete(draftKey);
				bucket.committed.set(draftKey, created.todo.id);
				committed.push({ draftKey, todo: created.todo });
				if (caller.subscriberId) this.#delta.subscribe(caller.subscriberId, created.todo.id);
				progressed = true;
			}
		}
		return ok({ committed, nextState: state });
	}

	#applyEntityMutation({ entityId, prefix, field, value, now, bucket }, caller) {
		const res = mutateEntityField(this.#state, {
			entityId,
			prefix,
			field,
			value,
			now,
			draftEnv: bucket,
		});
		if (!res.ok) return res;
		if (!res.changed) {
			return ok({
				staged: false,
				uri: `todo://${entityId}/${field}`,
				entityId,
				committed: [],
				newlyReady: [],
				completedSelfWorkers: [],
				text: `Unchanged todo://${entityId}/${field}`,
			});
		}
		return this.#finalizeUriMutation(res.nextState, caller, {
			entityId,
			uri: `todo://${entityId}/${field}`,
			committed: [],
			completedSelfWorkers: res.completedSelfWorkers ?? [],
		});
	}

	#finalizeUriMutation(nextState, caller, { entityId = null, uri, committed = [], completedSelfWorkers = [] }) {
		const undelivered = computeUndeliveredFrontier(nextState, this.#frontierDelivered);
		let finalState = nextState;
		let wake = null;

		if (caller.role === "steward") {
			for (const id of undelivered) this.#frontierDelivered.add(id);
		} else if (undelivered.length > 0) {
			const wakePlan = planWakeForSignals(nextState, { hasNewFrontier: true });
			finalState = wakePlan.nextState;
			wake = wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null;
		}

		this.#state = finalState;
		this.#tailDispatch({
			persist: true,
			publish: true,
			wake,
		});

		const summaryObj = {};
		if (committed.length > 0) {
			summaryObj.committed = Object.fromEntries(committed.map(({ draftKey, todo }) => [draftKey, `todo://${todo.id}`]));
		} else if (entityId) {
			summaryObj.updated = uri;
		}
		if (caller.role === "steward" && undelivered.length > 0) {
			summaryObj.newlyReady = undelivered;
		}
		if (caller.role === "steward") {
			const newlyDoneFacts = this.#state.facts
				.filter((f) => computeFactCoverage(f, this.#state.todos).status === "done")
				.map((f) => f.id);
			if (newlyDoneFacts.length > 0) summaryObj.factsDone = newlyDoneFacts;
		}

		return ok({
			staged: false,
			uri,
			entityId: entityId ?? committed[0]?.todo.id ?? null,
			committed,
			newlyReady: caller.role === "steward" ? undelivered : [],
			completedSelfWorkers,
			text: renderYamlView(summaryObj),
		});
	}

	// =========================================================================
	// Event Gatekeepers (User Input / Steward Turn / Pause / Abort)
	// =========================================================================

	recordUserFact(text) {
		const now = this.#now();
		const res = appendUserFact(this.#state, { text, now });
		if (!res.ok) return res;
		this.#state = res.nextState;
		const deltaFrame = renderFactCreatedDelta(res.fact, this.#state.revision);
		// Synchronize delta baseline so Steward's before_agent_start does not re-emit F-xxx twice.
		this.#deltaState = this.#state;
		this.#tailDispatch({
			persist: true,
			publish: true,
		});
		return ok({
			fact: res.fact,
			deltaText: deltaFrame,
		});
	}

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

	onStewardEnd({ askedUser = false, aborted = false } = {}) {
		const now = this.#now();
		const endPlan = reconcileStewardEnd(this.#state, this.#frontierDelivered, {
			askedUser: Boolean(askedUser),
			aborted: Boolean(aborted),
			interactive: this.#isInteractive(),
		});
		const dispatch = aborted
			? { nextState: endPlan.nextState, slots: [], workerSpecs: [] }
			: this.#planReadyWorkers(endPlan.nextState, now);
		const { workerSpecs } = dispatch;
		this.#commitWorkerPlan(dispatch);
		this.#tailDispatch({
			persist: endPlan.nudge || workerSpecs.length > 0,
			publish: true,
			workerSpecs,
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
			const dispatch = this.#planReadyWorkers(res.nextState, now);
			const undelivered = computeUndeliveredFrontier(dispatch.nextState, this.#frontierDelivered);
			const wakePlan = planWakeForSignals(dispatch.nextState, { hasNewFrontier: undelivered.length > 0 });
			const { workerSpecs } = dispatch;
			this.#commitWorkerPlan({ ...dispatch, nextState: wakePlan.nextState });
			this.#tailDispatch({
				persist: true,
				publish: true,
				workerSpecs,
				wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
			});
			return ok({
				enginePaused: false,
				globalPause: false,
				dispatched: workerSpecs.map((s) => s.workerId),
			});
		}
		const nextSoft = mode === "soft" ? true : !this.#state.enginePaused;
		const res = setPauseMode(this.#state, {
			enginePaused: nextSoft,
			globalPause: nextSoft ? this.#state.globalPause : false,
			pauseReason: nextSoft ? (reason ?? "Soft paused by operator.") : null,
		});
		const dispatch = nextSoft
			? { nextState: res.nextState, slots: [], workerSpecs: [] }
			: this.#planReadyWorkers(res.nextState, now);
		const undelivered = nextSoft ? [] : computeUndeliveredFrontier(dispatch.nextState, this.#frontierDelivered);
		const wakePlan = nextSoft
			? { wake: false, nextState: dispatch.nextState }
			: planWakeForSignals(dispatch.nextState, { hasNewFrontier: undelivered.length > 0 });
		const { workerSpecs } = dispatch;
		this.#commitWorkerPlan({ ...dispatch, nextState: wakePlan.nextState });
		this.#tailDispatch({
			persist: true,
			publish: true,
			workerSpecs,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			enginePaused: this.#state.enginePaused,
			globalPause: this.#state.globalPause,
			dispatched: workerSpecs.map((s) => s.workerId),
		});
	}

	onUserAbort(reason = "Aborted by user (Esc).") {
		const hasActiveWorkers = this.#state.workers.some((w) => w.status === "running" || w.status === "queued");
		if (this.#state.globalPause && this.#runningSlots.size === 0 && !hasActiveWorkers && this.#state.steward.state !== "WAKING") {
			this.#tickets.syncRunHold(false);
			return ok({
				globalPause: true,
				pauseReason: this.#state.pauseReason,
				affectedWorkerIds: [],
				affectedCardIds: [],
				assumption: null,
			});
		}
		return this.#triggerGlobalPause(reason, { emitBlocker: false, workerStatus: "paused", now: this.#now() });
	}

	#triggerGlobalPause(reason, { emitBlocker, workerStatus = "queued", now, state = this.#state, releasedKey = null, usage = null }) {
		const res = enterGlobalPause(state, { reason, emitBlocker, workerStatus, now });
		if (releasedKey) {
			const released = this.#runningSlots.get(releasedKey);
			if (released) this.#delta.unsubscribe(released.subscriberId);
			this.#runningSlots.delete(releasedKey);
		}
		if (usage) {
			this.#workerUsage.set(usage.workerId, usage.result.card);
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
			affectedWorkerIds: res.affectedWorkerIds,
			affectedCardIds: res.affectedWorkerIds,
			assumption: res.assumption,
		});
	}

	// =========================================================================
	// Tool Commands (Steward / Worker)
	// =========================================================================

	executeDispatch(params, options = {}) {
		const now = this.#now();
		const res = dispatchWorker(this.#state, {
			todos: params?.todos,
			model: params?.model ?? null,
			self: params?.self ?? false,
			toolCallId: options?.toolCallId ?? params?.toolCallId ?? null,
			ownerId: this.#ownerId,
			now,
		});
		if (!res.ok) return res;
		const dispatch = this.#planReadyWorkers(res.nextState, now);
		const { workerSpecs } = dispatch;
		this.#commitWorkerPlan(dispatch);
		this.#tailDispatch({
			persist: true,
			publish: true,
			workerSpecs,
		});
		const dispatched = res.worker.self
			? [res.worker.id, ...workerSpecs.map((s) => s.workerId)]
			: workerSpecs.map((s) => s.workerId);
		return ok({
			worker: res.worker,
			dispatched,
		});
	}

	executeResurrect(params, options = {}) {
		const id = trimOrNull(params?.id);
		const parsed = parseEntityId(id, "W");
		const workerId = parsed?.id ?? id;
		const target = this.#state.workers.find((w) => w.id === workerId);
		if (target?.ownerId && target.ownerId !== this.#ownerId) {
			return failure("READ_ONLY", "Foreign Worker is read-only.");
		}
		let slot = null;
		for (const entry of this.#runningSlots.values()) {
			if (!entry.cancelled && entry.workerId === workerId) {
				slot = entry;
				break;
			}
		}
		const now = this.#now();
		const res = resurrectWorker(this.#state, {
			id: workerId,
			todos: params?.todos,
			model: params?.model,
			self: params?.self,
			toolCallId: options?.toolCallId ?? params?.toolCallId ?? null,
			hasSlot: Boolean(slot),
			now,
		});
		if (!res.ok) return res;
		const changed = this.#state !== res.nextState;
		const aborts = [];
		if (slot && !slot.cancelled) {
			slot.cancelled = true;
			this.#delta.unsubscribe(slot.subscriberId);
			aborts.push({ controller: slot.controller, reason: "TODO_RESURRECT" });
		}
		const dispatch = this.#planReadyWorkers(res.nextState, now);
		const { workerSpecs } = dispatch;
		this.#commitWorkerPlan(dispatch);
		this.#tailDispatch({
			persist: changed || workerSpecs.length > 0,
			publish: true,
			workerSpecs,
			aborts,
		});
		const latestWorker = cloneWorker(this.#state.workers.find((w) => w.id === res.worker.id));
		const dispatched = latestWorker.self
			? [latestWorker.id, ...workerSpecs.map((s) => s.workerId)]
			: workerSpecs.map((s) => s.workerId);
		return ok({
			worker: latestWorker,
			unchanged: res.unchanged,
			dispatched,
		});
	}

	executeCancel(params) {
		const rawId = trimOrNull(params?.id ?? params?.cardId);
		const now = this.#now();
		const res = cancelWorkerOrTodo(this.#state, {
			id: rawId,
			reason: params?.reason ?? null,
			now,
		});
		if (!res.ok) return res;
		const cancelledId = res.cancelledWorker?.id ?? null;
		const { nextState, aborts } = cancelledId
			? this.#cancelSlots(res.nextState, res.cancelledWorker.cancelReason, cancelledId)
			: { nextState: res.nextState, aborts: [] };
		const dispatch = this.#planReadyWorkers(nextState, now);
		const { workerSpecs } = dispatch;
		this.#commitWorkerPlan(dispatch);
		// Any Todo released by the cancelled Worker returns to Ready Frontier; record for Steward's current turn.
		const undelivered = computeUndeliveredFrontier(this.#state, this.#frontierDelivered);
		for (const id of undelivered) this.#frontierDelivered.add(id);
		this.#tailDispatch({
			persist: true,
			publish: true,
			workerSpecs,
			aborts,
		});
		return ok({
			cancelledWorker: res.cancelledWorker,
			blockedTodo: res.blockedTodo,
			wasRunning: res.wasRunning,
			newlyReady: undelivered,
		});
	}

	executeAck(params) {
		const res = ackAssumptions(this.#state, { todos: params?.todos ?? params?.ids });
		if (!res.ok) return res;
		if (res.changed) {
			this.#state = res.nextState;
			this.#tailDispatch({ persist: true, publish: true });
		}
		return ok({ acked: res.acked, changed: res.changed });
	}

	executeSide(workerId, epoch, params) {
		const now = this.#now();
		const res = enqueueSideAssumption(this.#state, {
			workerId,
			epoch,
			todos: params?.todos,
			body: params?.body,
			now,
		});
		if (!res.ok) return res;
		const slot = this.#runningSlots.get(slotKeyOf(workerId, epoch));
		if (slot) {
			for (const id of res.assumption.key) slot.sideCoveredIds.add(id);
		}
		const wakePlan = planWakeForSignals(res.nextState);
		this.#state = wakePlan.nextState;
		this.#tailDispatch({
			persist: true,
			publish: true,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			assumption: res.assumption,
		});
	}

	// =========================================================================
	// Async Ticket Reconcilers
	// =========================================================================

	claimWakeBatch(wakeEpoch, { nudge = false } = {}) {
		const res = claimWakeSignals(this.#state, wakeEpoch, this.#frontierDelivered, { nudge });
		if (!res.ok) {
			this.#state = res.nextState;
			this.#tailDispatch({ publish: true });
			return ok({ claimed: false, assumptionIds: [], frontierIds: [], prompt: null });
		}
		const summary = this.#summaryProjection(res.nextState);
		const prompt = buildStewardWakePrompt(res.nextState, {
			assumptions: res.assumptions,
			frontierIds: res.frontierIds,
			uncovered: res.uncovered,
			summary,
			nudge,
		});
		this.#state = res.nextState;
		this.#tailDispatch({ persist: res.assumptionIds.length > 0, publish: true });
		return ok({
			claimed: true,
			assumptionIds: res.assumptionIds,
			frontierIds: res.frontierIds,
			prompt,
		});
	}

	reconcileWakeFailure(wakeEpoch, claim = {}) {
		this.#state = reconcileWakeFailure(this.#state, wakeEpoch, claim, this.#frontierDelivered);
		this.#tailDispatch({ persist: (claim?.assumptionIds?.length ?? 0) > 0, publish: true });
		return ok({ stewardState: this.#state.steward.state });
	}

	reconcileContextManifest(workerId, epoch, manifest) {
		const slot = this.#runningSlots.get(slotKeyOf(workerId, epoch));
		if (!slot || slot.cancelled) return;
		const worker = this.#state.workers.find((w) => w.id === workerId && w.epoch === epoch);
		if (!worker) return;
		if (JSON.stringify(worker.contextManifest ?? undefined) === JSON.stringify(manifest ?? undefined)) return;
		const next = { ...worker };
		if (manifest) next.contextManifest = { ...manifest };
		else delete next.contextManifest;
		this.#state = {
			...this.#state,
			revision: this.#state.revision + 1,
			workers: this.#state.workers.map((entry) => (entry === worker ? next : entry)),
		};
		this.#tailDispatch({ persist: true });
	}

	reconcileWorkerSessionRef(workerId, epoch, ref) {
		const slot = this.#runningSlots.get(slotKeyOf(workerId, epoch));
		if (!slot || slot.cancelled) return;
		const worker = this.#state.workers.find((w) => w.id === workerId && w.epoch === epoch);
		if (!worker || (!ref && !worker.sessionRef)) return;
		const next = { ...worker };
		if (ref) next.sessionRef = { ...ref };
		else delete next.sessionRef;
		this.#state = {
			...this.#state,
			revision: this.#state.revision + 1,
			workers: this.#state.workers.map((entry) => (entry === worker ? next : entry)),
		};
		this.#tailDispatch({ persist: true });
	}

	reconcileWorkerStage(workerId, epoch, rawResult = {}) {
		const now = this.#now();
		const key = slotKeyOf(workerId, epoch);
		const slot = this.#runningSlots.get(key);
		if (!slot) return ok({ released: false, dispatched: [] });

		const resultPlan = this.#planWorkerResult(this.#state, workerId, epoch, slot, rawResult, now);
		let nextState = resultPlan.state;
		let persisted = nextState !== this.#state;

		const sessionErr = extractSessionError(rawResult);
		if (!slot.cancelled && sessionErr && isUsageLimitError(sessionErr)) {
			return this.#triggerGlobalPause(`Provider usage limit detected: ${sessionErr}`, {
				emitBlocker: true,
				now,
				state: nextState,
				releasedKey: key,
				usage: resultPlan.usage,
			});
		}

		if (!slot.cancelled) {
			const reconciled = reconcileWorkerExit(nextState, {
				workerId,
				epoch,
				sideCoveredIds: [...slot.sideCoveredIds],
				outcome: {
					ok: Boolean(rawResult?.ok),
					aborted: Boolean(rawResult?.aborted),
					text: rawResult?.text ?? null,
					error: sessionErr,
				},
				now,
			});
			nextState = reconciled.nextState;
			persisted ||= !reconciled.stale;
		}

		const remainingSlots = new Map(this.#runningSlots);
		remainingSlots.delete(key);
		const dispatch = this.#planReadyWorkers(nextState, now, remainingSlots);
		const undelivered = computeUndeliveredFrontier(dispatch.nextState, this.#frontierDelivered);
		const wakePlan = planWakeForSignals(dispatch.nextState, { hasNewFrontier: undelivered.length > 0 });
		const { workerSpecs } = dispatch;

		this.#delta.unsubscribe(slot.subscriberId);
		this.#runningSlots.delete(key);
		if (resultPlan.usage) {
			this.#workerUsage.set(resultPlan.usage.workerId, resultPlan.usage.result.card);
			this.#modelDensity.set(resultPlan.usage.densityKey, resultPlan.usage.result.density);
		}
		this.#commitWorkerPlan({ ...dispatch, nextState: wakePlan.nextState });

		this.#tailDispatch({
			persist: persisted || workerSpecs.length > 0,
			publish: true,
			workerSpecs,
			wake: wakePlan.wake ? { wakeEpoch: wakePlan.wakeEpoch, nudge: false } : null,
		});
		return ok({
			released: true,
			dispatched: workerSpecs.map((s) => s.workerId),
		});
	}

	renderClosureForIds(ids) {
		const closure = computeClosure(this.#state, ids);
		if (!closure.ok) return closure;
		return ok({
			ids: closure.ids,
			yaml: renderClosureYaml(closure.nodes, this.#state),
		});
	}
}
