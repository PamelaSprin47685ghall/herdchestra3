// Pure mechanical composition root for herdchestra3-host-omp.
//
// Imports ONLY `{ createEngine }` from `"herdchestra3"` (enforced by ratchet).
// Instantiates host adapters and wires native Kanban tools, hooks, and commands.

import { randomUUID } from "node:crypto";
import path from "node:path";
import { createEngine } from "herdchestra3";
import {
	addChineseReminder,
	chineseEnv,
	defaultModelEnv,
	didTurnAskUser,
	formatBoardCommandOutput,
	hardStopMessage,
	resumeMessage,
	retryContext as buildRetryContext,
	roleOf as pureRoleOf,
	sessionKey,
	isTerminalResult,
	shouldObserveUsage,
	shouldQuarantineRestore,
	shouldRecordUserPrompt,
	softPauseMessage,
	stewardStartResponse,
	wakeCapability,
} from "../domain/activation-policy.mjs";
import { readDevOpsChronicle } from "../host/chronicle-reader.mjs";
import { formatDiagnostics, record, snapshot as diagSnapshot } from "../host/diagnostics.mjs";
import { createGoalNudgeGuard } from "../host/goal-nudge-guard.mjs";
import { createKanbanEventBridge } from "../host/kanban-events.mjs";
import { getProcessRegistry } from "../host/process-registry.mjs";
import { createRunHold } from "../host/run-hold.mjs";
import { createStatusWidget, formatKanbanStatusLine } from "../host/status-widget.mjs";
import { documentError } from "../domain/tool-document-policy.mjs";
import { createKanbanStorage } from "../host/storage.mjs";
import { createTaskRunner, hasRunSubprocess } from "../host/task-runner.mjs";
import { installToolGate } from "../host/tool-gate.mjs";
import { installUserAbortCapture } from "../host/user-abort.mjs";
import { messageUsage, persistTaskUsage, readBranchUsage } from "../host/usage.mjs";
import { wireHostDiagnosis } from "./diagnosis.mjs";


const engineStorage = new WeakMap();
const externalWorker = Object.freeze({ role: "external" });

export function wireExtension(pi, env = process.env, options = {}) {
	const registry = options.registry ?? getProcessRegistry();
	const writeQueue = registry.writeQueue();
	const statusWidget = createStatusWidget();

	let rootCtx = null;
	let storage = null;
	let engine = null;
	let engineCwd = null;
	// Per-cwd restore bookkeeping. Numbering/recovery correctness demands that a
	// board is hydrated exactly once per engine lifetime, and RE-hydrated whenever
	// this process attaches a different conversation (session switch / cross-cwd
	// resume) to an engine it has never restored. Keyed by canonical cwd.
	const restoreStateByCwd = new Map();
	let goalGuard = null;
	const sessions = new Map();
	const sessionFor = (ctx) => sessions.get(sessionKey(ctx));

	const getRootContext = () => rootCtx;

	const bindingKeys = new WeakMap();
	const agentIdOf = (ctx) => ctx?.agent?.id ?? ctx?.agentId;
	const previousBinding = (ctx) => {
		const key = sessionKey(ctx);
		return key && typeof key === "object" ? bindingKeys.get(key) : sessionFor(ctx)?.binding;
	};
	// The effective project directory a hook context belongs to. omp records the
	// session's ORIGINAL project directory in `getRecordedCwd()`; `getCwd()` is
	// the live cwd, which keeps the launch directory when the cross-directory
	// rescope fails. Board identity must follow the session's own project root,
	// or a session resumed in the wrong directory reads/writes a foreign board.
	// Recorded cwd wins; live cwd then ctx.cwd keep legacy contexts working.
	const canonicalCwd = (cwd) => path.resolve(cwd || process.cwd());
	const cwdOf = (ctx) => {
		const manager = ctx?.sessionManager;
		const recorded = manager?.getRecordedCwd?.() ?? manager?.getCwd?.();
		return canonicalCwd(typeof recorded === "string" && recorded ? recorded : ctx?.cwd);
	};
	const isWorker = (ctx) => previousBinding(ctx) || /^K-\d+-(?:qa|devops)(?:-\d+)?$/.test(agentIdOf(ctx) ?? "");
	const roleOf = (ctx) => {
		const binding = registry.bindingOf(agentIdOf(ctx));
		const previous = previousBinding(ctx);
		if (binding && (!binding.accepts || binding.accepts(ctx)) && (!previous || previous === binding || binding.resumes?.(sessionKey(ctx)))) return binding;
		return isWorker(ctx) ? externalWorker : pureRoleOf(ctx, registry);
	};
	const guardStage = (ctx) => {
		const identity = roleOf(ctx);
		if (identity.isActive ? identity.isActive() : identity.role !== "external" || !isWorker(ctx)) return true;
		ctx?.abort?.();
		return false;
	};

	const runHold = createRunHold({ getRootContext });
	let usageWrites = Promise.resolve();
	const eventBridge = createKanbanEventBridge(pi, () => engine?.station ?? null);
	const resolveDefaultModel = () => defaultModelEnv(env) ?? (rootCtx?.model ? `${rootCtx.model.provider}/${rootCtx.model.id}` : null);
	const taskRunner = createTaskRunner({
		pi,
		registry,
		getRootContext,
		getDefaultModel: resolveDefaultModel,
		getMaxGoalNudges: () => engine.station.snapshot().limits.maxNudges,
		// A stage's worker always lands in the engine's canonical project directory;
		// the root context cwd can trail a cross-directory session switch. The cwd
		// is captured at run() invocation time — never re-read lazily from the
		// mutable module binding inside async windows.
		getBoardCwd: (cwd) => cwd ?? engineCwd,
		runSubprocessOverride: options.runSubprocess ?? null,
		extensionPath: options.extensionPath,
		async onUsage({ owner, agentId, usage }) {
			// Serialize off-screen writes so independent managers cannot open the same
			// transcript at the same time. Recheck ownership inside the queue.
			const pending = usageWrites.then(() => persistTaskUsage(owner, agentId, usage));
			usageWrites = pending.catch(() => {});
			if (!await pending) return;
			if (rootCtx?.sessionManager?.getSessionId?.() === owner.sessionId) {
				statusWidget.updateUsage(readBranchUsage(rootCtx.sessionManager));
			}
			pi.events?.emit?.("session:usage-changed", { sessionId: owner.sessionId });
		},
	});

	function ensureEngine(cwd) {
		const effectiveCwd = canonicalCwd(cwd);
		if (engine && engineCwd === effectiveCwd) return engine;
		engineCwd = effectiveCwd;
		engine = registry.engineFor(effectiveCwd, () => {
			const localStorage = createKanbanStorage(effectiveCwd, registry.ownerId, (error) => record("kanban-storage", error));
			const maxConcurrent = Number.parseInt(env?.HERD_MAX_CONCURRENT ?? "", 10);
			const limits = Number.isInteger(maxConcurrent) && maxConcurrent > 0
				? { maxConcurrent }
				: null;
			const created = createEngine({
				chinese: chineseEnv(env),
				defaultModel: resolveDefaultModel,
				limits,
				ownerId: registry.ownerId,
				onDelta: (deliveries) => registry.broadcastDeltas(registry.peekEngine(effectiveCwd), deliveries),
				canDeliverDelta: (subscriberId) => registry.canSteer(registry.peekEngine(effectiveCwd), subscriberId),
				coalesceWakeMs: options.coalesceWakeMs ?? 50,
				host: {
					session: {
						roleOf,
						isInteractive: () => Boolean(rootCtx?.hasUI),
					},
					task: {
						// The engine's canonical project cwd is fixed at creation and
						// captured here in the closure — later cross-cwd engine switches
						// can never redirect this engine's workers to a foreign board.
						run: (spec) => taskRunner.run(spec, { cwd: effectiveCwd }),
					},
					steward: {
						async wake(prompt) {
							const capability = wakeCapability(pi);
							if (!capability.ok) return capability;
							await pi.sendUserMessage(prompt, { deliverAs: "followUp" });
							return { ok: true };
						},
					},
					storage: {
						loadBoard: () => localStorage.loadBoard(),
						saveBoard: localStorage.saveBoard,
						prepareSkill: localStorage.prepareSkill,
						readDeliverable: localStorage.readDeliverable,
						readSharedFiles: localStorage.readSharedFiles,
						readDevOpsChronicle,
						appendCardLog: (cardId, entry) => localStorage.appendCardLog(cardId, entry),
						scanNumberingFloor: () => localStorage.scanNumberingFloor(),
					},
					runHold: {
						sync: (active) => runHold.sync(active),
					},
					ui: {
						publishBoard(snapshot) {
							statusWidget.update(snapshot);
							eventBridge.publish(snapshot);
						},
					},
					report: {
						record,
					},
				},
			});
			engineStorage.set(created, localStorage);
			return created;
		});
		storage = engineStorage.get(engine);
		return engine;
	}

	// Build a temporary engine template so tool metadata is registered eagerly at load time.
	const initialCwd = options.cwd ?? process.cwd();
	const bootEngine = ensureEngine(initialCwd);

	for (const tool of bootEngine.tools) {
		pi.registerTool({
			...tool,
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const liveEngine = ensureEngine(cwdOf(ctx));
				const identity = roleOf(ctx);
				const liveTool = liveEngine.tools.find((t) => t.name === tool.name) ?? tool;
				const execute = () => guardStage(ctx)
					? liveTool.execute(toolCallId, params, signal, onUpdate, ctx)
					: documentError("This Kanban stage is no longer active.");
				const result = await (tool.name === "kanban_verdict" ? writeQueue.serializeWrite(tool.name, params, cwdOf(ctx), execute, signal) : execute());
				const skills = result.details?.emitted?.map(({ id }) => id) ?? result.details?.triageIds;
				if (skills?.length) await liveEngine.prepareSkills(skills);
				if (isTerminalResult(result)) identity.onTerminal?.(tool.name);
				return result;
			},
		});
	}

	wireHostDiagnosis(pi, {
		roleOf,
		hasRunner: () => hasRunSubprocess(pi, options.runSubprocess ?? null),
	});

	installToolGate({
		pi,
		roleOf,
		writeQueue,
		guardStage,
		loadOmp: options.loadOmp,
		protocolFor(ctx) {
			const engine = ensureEngine(cwdOf(ctx));
			const live = sessionFor(ctx);
			return { engine, storage: engineStorage.get(engine) ?? storage, subscribe: (entity) => registry.subscribeSession(live, entity) };
		},
		onAgent(ctx, agent, session) {
			roleOf(ctx).onAgent?.(agent, session);
			const live = registerSession(ctx, ensureEngine(cwdOf(ctx)));
			if (live) {
				live.agent = agent;
				if (session?.agent?.state && typeof agent?.steer === "function") live.nativeAgent = agent;
			}
		},
		onStageContract(ctx, tools, session) {
			return roleOf(ctx).onContract?.(tools, session);
		},
	});

	function registerSession(ctx, engine) {
		const key = sessionKey(ctx);
		const identity = roleOf(ctx);
		const { role, cardId } = identity;
		if (role === "external") return null;
		const binding = role === "steward" ? null : identity;
		const previous = sessions.get(key);
		if (previous?.engine === engine && previous.binding === binding) return previous;
		if (previous) registry.unregisterSession(previous.engine, previous.subscriberId, previous);
		const agentId = agentIdOf(ctx);
		const subscriberId = binding ? binding.subscriberId ?? agentId : `steward:${randomUUID()}`;
		const session = { engine, subscriberId, role, cardId, binding, agentId, pi, agent: ctx?.session?.agent ?? ctx?.agent, pending: [],
			onDetach() { if (sessions.get(key) === session) sessions.delete(key); },
		};
		if (!registry.registerSession(engine, session)) return null;
		if (binding && key && typeof key === "object") bindingKeys.set(key, binding);
		sessions.set(key, session);
		return session;
	}

	// Restore bookkeeping is tracked per canonical cwd. A Herdchestra board is
	// PROJECT-scoped (`.kanban/board.json` under the project root), not
	// session-scoped: every session whose recorded cwd resolves to the same
	// project shares one board and one numbering sequence. Correctness therefore
	// reduces to two rules:
	//   1. the engine is keyed by the session's canonical project cwd;
	//   2. each engine hydrates its board exactly once, before any K/T allocation.
	// `serial` chains concurrent first-starts so two simultaneous attachments
	// cannot both hydrate (a second restore would clobber live in-memory state).
	const restoreState = (cwd) => {
		let entry = restoreStateByCwd.get(cwd);
		if (!entry) {
			entry = { restored: false, serial: Promise.resolve() };
			restoreStateByCwd.set(cwd, entry);
		}
		return entry;
	};

	async function hydrateBoard(cwd, liveEngine) {
		const state = restoreState(cwd);
		const store = engineStorage.get(liveEngine);
		const res = await liveEngine.restoreFromDisk();
		if (shouldQuarantineRestore(res)) {
			// Preserve the corrupt bytes before any persistBoard overwrites board.json.
			try {
				const moved = await store?.quarantineBoard();
				record("restore", new Error(`Corrupt .kanban/board.json quarantined to ${moved}`), { code: res.code });
			} catch (error) {
				record("restore", error, { phase: "quarantine" });
			}
		}
		// Hydration bookkeeping: a restore outcome is definitive (numbering
		// settled) when the station actually reconciled — success, empty board,
		// or quarantined-corrupt bytes whose high water was applied. A transient
		// IO failure (RESTORE_ERROR with no reconciliation) must NOT latch
		// `restored`, or every later attachment is short-circuited onto a
		// never-hydrated board whose counters sit at 1.
		state.restored = res.ok === true || shouldQuarantineRestore(res);
		if (store) await store.publishPeer(liveEngine.station.serializedBoard());
	}

	/**
	 * Numbering-critical hydration gate. Runs inside the per-cwd serial chain.
	 * Every Steward session attachment must pass through here before any triage
	 * or card allocation can happen, or K/T numbering restarts at 1 against a
	 * populated board. Once an engine has hydrated, later sessions in the same
	 * project share the live board without re-restoring.
	 */
	async function ensureBoardHydrated(cwd, liveEngine) {
		const state = restoreState(cwd);
		const run = async () => {
			if (state.restored) return;
			await hydrateBoard(cwd, liveEngine);
		};
		const chained = state.serial.then(run, run);
		state.serial = chained.catch(() => {});
		return chained;
	}

	pi.on("session_start", async (_event, ctx) => {
		const { role } = roleOf(ctx);
		if (role === "external") return;
		// Capture the canonical project cwd BEFORE the first await: reading the
		// module-level mutable `engineCwd` after an async window races with any
		// concurrent cross-cwd engine switch.
		const targetCwd = cwdOf(ctx);
		const liveEngine = ensureEngine(targetCwd);
		const session = registerSession(ctx, liveEngine);
		if (!session) return;
		liveEngine.markNeedsFullResync(session.subscriberId);
		if (role === "steward") {
			rootCtx = ctx;
			await statusWidget.attach(ctx);
			eventBridge.attach();
			installUserAbortCapture(ctx, (reason) => liveEngine.station.onUserAbort(reason));
			if (!goalGuard) goalGuard = createGoalNudgeGuard({ ctx, station: liveEngine.station, report: record, load: options.loadOmp });
			await goalGuard;
			await ensureBoardHydrated(targetCwd, liveEngine);
			statusWidget.updateUsage(readBranchUsage(ctx?.sessionManager));
			statusWidget.update(liveEngine.station.snapshot());
			eventBridge.publish(liveEngine.station.snapshot());
		}
	});
	const resyncSession = (_event, ctx) => {
		if (roleOf(ctx).role === "external") return;
		const liveEngine = ensureEngine(cwdOf(ctx));
		const session = registerSession(ctx, liveEngine);
		if (session) liveEngine.markNeedsFullResync(session.subscriberId);
	};
	// `session_switch` covers in-process conversation changes: `switch_session`,
	// fork, and resume. A resume can attach a conversation whose canonical project
	// cwd differs from the one this process launched in; the board for THAT cwd
	// must be hydrated before the next turn or K/T numbering restarts from 1.
	const refreshSession = async (event, ctx) => {
		// Same immutable-binding rule as session_start: capture once, use the
		// local binding across every async window below.
		const targetCwd = cwdOf(ctx);
		resyncSession(event, ctx);
		if (roleOf(ctx).role === "steward") {
			rootCtx = ctx;
			const liveEngine = ensureEngine(targetCwd);
			await ensureBoardHydrated(targetCwd, liveEngine);
			statusWidget.updateUsage(readBranchUsage(ctx.sessionManager));
			statusWidget.update(liveEngine.station.snapshot());
			eventBridge.publish(liveEngine.station.snapshot());
			return statusWidget.attach(ctx);
		}
	};
	pi.on("session_compact", refreshSession);
	pi.on("session_switch", refreshSession);
	for (const event of ["session_branch", "session_clear"]) {
		try { pi.on(event, refreshSession); } catch { /* Optional host event. */ }
	}

	pi.on("tool_execution_end", (event, ctx) => {
		roleOf(ctx).onToolDelivered?.(event.toolName, event.isError);
	});

	pi.on("message_end", (event, ctx) => {
		const usage = messageUsage(event?.message);
		if (!usage) return undefined;
		const identity = roleOf(ctx);
		if (shouldObserveUsage(event.message.stopReason)) identity.onUsage?.(usage);
		if (identity.role === "steward") statusWidget.updateUsage(readBranchUsage(ctx.sessionManager));
		return undefined;
	});

	const refreshCommittedUsage = (_event, ctx) => {
		if (roleOf(ctx).role === "steward") statusWidget.updateUsage(readBranchUsage(ctx.sessionManager));
	};
	// OMP can emit message_end before appending the message to the journal.
	pi.on("turn_end", refreshCommittedUsage);
	pi.on("agent_end", refreshCommittedUsage);

	pi.on("before_agent_start", async (event, ctx) => {
		if (!guardStage(ctx)) return undefined;
		const identity = roleOf(ctx);
		if (identity.role === "external") return undefined;
		const liveEngine = ensureEngine(cwdOf(ctx));
		const live = registerSession(ctx, liveEngine);
		if (!live) return undefined;
		const { role, subscriberId } = live;
		const retryContext = buildRetryContext(event);
		const message = await registry.drainSession(liveEngine, engineStorage.get(liveEngine) ?? storage, subscriberId, retryContext);
		if (!guardStage(ctx) || (role !== "steward" && roleOf(ctx) !== identity)) return undefined;
		if (role !== "steward") {
			const workerMessage = addChineseReminder(message, liveEngine.station.chineseReminder());
			return !identity.resuming && workerMessage ? { message: workerMessage } : undefined;
		}
		rootCtx = ctx;
		installUserAbortCapture(ctx, (reason) => liveEngine.station.onUserAbort(reason));
		if (shouldRecordUserPrompt(event)) {
			liveEngine.station.onUserPrompt();
		}
		liveEngine.station.onStewardStart();
		return stewardStartResponse(addChineseReminder(message, liveEngine.station.chineseReminder()), liveEngine.stewardSystemPrompt, event?.systemPrompt);
	});

	const commitDelivered = (_event, ctx) => {
		roleOf(ctx).onAdmission?.();
		const session = sessionFor(ctx);
		if (session) registry.commitSession(session.engine, session.subscriberId);
	};
	for (const event of ["agent_start", "turn_start"]) {
		try { pi.on(event, commitDelivered); } catch { /* Optional host event. */ }
	}

	pi.on("agent_end", (event, ctx) => {
		commitDelivered(event, ctx);
		const { role } = roleOf(ctx);
		if (role !== "steward") return undefined;
		const liveEngine = ensureEngine(cwdOf(ctx));
		const askedUser = didTurnAskUser(event?.messages);
		liveEngine.station.onStewardEnd({ askedUser });
		return undefined;
	});

	pi.on("session_stop", async (event, ctx) => {
		const { role } = roleOf(ctx);
		if (role !== "steward") return undefined;
		const liveEngine = ensureEngine(cwdOf(ctx));
		if (!ctx?.hasUI && liveEngine.station.shouldHoldRun()) {
			await runHold.waitUntilReleased(event?.signal);
		}
		return undefined;
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const key = sessionKey(ctx);
		const session = sessions.get(key);
		if (session) {
			sessions.delete(key);
			registry.unregisterSession(session.engine, session.subscriberId, session);
		}
		if ((session?.role ?? roleOf(ctx).role) !== "steward") return;
		const activeGuard = goalGuard;
		goalGuard = null;
		activeGuard?.then((dispose) => dispose()).catch((error) => record("goal-nudge-guard", error));
		runHold.release();
		eventBridge.detach();
		statusWidget.clear();
		rootCtx = null;
		await storage?.closePeer();
		if (engine && registry.peekEngine(engineCwd) === engine) registry.clearEngine(engineCwd);
		// The next attachment in this cwd must re-hydrate: process exit can lose
		// the newest in-memory board revision, and a fresh process never inherits
		// this one's restore bookkeeping.
		if (engineCwd) restoreStateByCwd.delete(engineCwd);
		engine = null;
	});

	if (typeof pi.registerCommand === "function") {
		pi.registerCommand("herd", {
			description: "Show or change chinese policy: /herd chinese [on|off|toggle|status]",
			handler: (args, ctx) => {
				const result = ensureEngine(cwdOf(ctx)).station.chineseCommand(args);
				ctx?.ui?.notify?.(result.message, result.ok ? "info" : "warning");
				return result.message;
			},
		});
		pi.registerCommand("kanban", {
			description: "Show Herdchestra 3 Kanban board summary",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(cwdOf(ctx));
				const text = formatBoardCommandOutput(liveEngine.station, formatKanbanStatusLine);
				ctx?.ui?.notify?.(text, "info");
				return text;
			},
		});
		pi.registerCommand("kanban-pause", {
			description: "Toggle soft pause (stop dispatching new cards; in-flight finish naturally)",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(cwdOf(ctx));
				const res = liveEngine.station.onPauseToggle("toggle-soft");
				const msg = softPauseMessage(res.enginePaused);
				ctx?.ui?.notify?.(msg, "info");
				return msg;
			},
		});
		pi.registerCommand("kanban-stop", {
			description: "Hard stop: abort all in-flight cards and return them safely to todo",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(cwdOf(ctx));
				const res = liveEngine.station.onPauseToggle("hard", "Stopped via /kanban-stop.");
				const msg = hardStopMessage(res);
				ctx?.ui?.notify?.(msg, "warning");
				return msg;
			},
		});
		pi.registerCommand("kanban-resume", {
			description: "Resume Kanban board from soft or hard pause",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(cwdOf(ctx));
				const res = liveEngine.station.onPauseToggle("resume");
				const msg = resumeMessage(res);
				ctx?.ui?.notify?.(msg, "info");
				return msg;
			},
		});
		pi.registerCommand("kanban-diag", {
			description: "Show recent 64-entry Herdchestra 3 diagnostics",
			handler: (_args, ctx) => {
				const entries = diagSnapshot();
				const text = entries.length > 0 ? formatDiagnostics(entries) : "No diagnostics recorded.";
				ctx?.ui?.notify?.(text, "info");
				return text;
			},
		});
	}

	return Object.freeze({
		engine: bootEngine,
		registry,
		writeQueue,
		runHold,
		statusWidget,
		eventBridge,
	});
}
