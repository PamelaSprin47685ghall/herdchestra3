// Pure mechanical composition root for herdchestra3-host-omp.
//
// Imports ONLY `{ createEngine }` from `"herdchestra3"` (enforced by ratchet).
// Instantiates host adapters and wires native Kanban tools, hooks, and commands.

import { randomUUID } from "node:crypto";
import path from "node:path";
import { createEngine } from "herdchestra3";
import {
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
	shouldRestoreBoard,
	softPauseMessage,
	stewardStartResponse,
	usageSubscriberId,
	wakeCapability,
} from "../domain/activation-policy.mjs";
import { formatDiagnostics, record, snapshot as diagSnapshot } from "../host/diagnostics.mjs";
import { goalFinishError, goalToolDescription } from "../host/goal-finish-gate.mjs";
import { createGoalNudgeGuard } from "../host/goal-nudge-guard.mjs";
import { createKanbanEventBridge } from "../host/kanban-events.mjs";
import { getProcessRegistry } from "../host/process-registry.mjs";
import { createRunHold } from "../host/run-hold.mjs";
import { createStatusWidget, formatKanbanStatusLine } from "../host/status-widget.mjs";
import { createKanbanStorage } from "../host/storage.mjs";
import { createTaskRunner, hasRunSubprocess } from "../host/task-runner.mjs";
import { installToolGate } from "../host/tool-gate.mjs";
import { installUserAbortCapture } from "../host/user-abort.mjs";
import { bindUsageSession, messageUsage, sharedUsage } from "../host/usage.mjs";
import { wireHostDiagnosis } from "./diagnosis.mjs";


export function wireExtension(pi, env = process.env, options = {}) {
	const registry = options.registry ?? getProcessRegistry();
	const writeQueue = registry.writeQueue();
	const statusWidget = createStatusWidget({ loadOmp: options.loadOmp });

	let rootCtx = null;
	let storage = null;
	let engine = null;
	let engineCwd = null;
	let restored = false;
	let goalGuard = null;
	const sessions = new Map();
	const sessionFor = (ctx) => sessions.get(sessionKey(ctx));

	const getRootContext = () => rootCtx;

	const roleOf = (ctx) => pureRoleOf(ctx, registry);

	const runHold = createRunHold({ getRootContext });
	const eventBridge = createKanbanEventBridge(pi, () => engine?.station ?? null);
	const taskRunner = createTaskRunner({
		pi,
		registry,
		getRootContext,
		getMaxGoalNudges: () => engine.station.snapshot().limits.maxNudges,
		runSubprocessOverride: options.runSubprocess ?? null,
		extensionPath: options.extensionPath,
		onUsage(event) {
			const { ledger } = sharedUsage();
			if (event.kind === "progress") ledger.recordProgressTokens(null, event.agentId, event.tokens);
			else ledger.recordResultUsage(null, event.agentId, event.usage);
			statusWidget.updateUsage(ledger.read(null));
		},
	});

	function ensureEngine(cwd) {
		const effectiveCwd = path.resolve(cwd || process.cwd());
		if (engine && engineCwd === effectiveCwd) return engine;
		engineCwd = effectiveCwd;
		storage = createKanbanStorage(effectiveCwd, registry.ownerId, (error) => record("peer-board", error));
		const localStorage = storage;
		engine = registry.engineFor(effectiveCwd, () => {
			const maxConcurrent = Number.parseInt(env?.HERD_MAX_CONCURRENT ?? "", 10);
			const limits = Number.isInteger(maxConcurrent) && maxConcurrent > 0
				? { maxConcurrent }
				: null;
			return createEngine({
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
						run: (spec) => taskRunner.run(spec),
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
						saveBoard: (serialized) => localStorage.saveBoard(serialized),
						appendCardLog: (cardId, entry) => localStorage.appendCardLog(cardId, entry),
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
		});
		return engine;
	}

	// Build a temporary engine template so tool metadata is registered eagerly at load time.
	const initialCwd = options.cwd ?? process.cwd();
	const bootEngine = ensureEngine(initialCwd);

	for (const tool of bootEngine.tools) {
		pi.registerTool({
			...tool,
			description: goalToolDescription(tool),
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const blocked = await goalFinishError(tool.name, roleOf(ctx));
				if (blocked) return blocked;
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
				const liveTool = liveEngine.tools.find((t) => t.name === tool.name) ?? tool;
				const result = await liveTool.execute(toolCallId, params, signal, onUpdate, ctx);
				if (isTerminalResult(result)) roleOf(ctx).onTerminal?.();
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
		loadOmp: options.loadOmp,
		protocolFor(ctx) {
			return { engine: ensureEngine(ctx?.cwd ?? initialCwd), storage, subscriberId: sessionFor(ctx)?.subscriberId };
		},
		onAgent(ctx, agent) {
			if (roleOf(ctx).role === "external") return;
			registerSession(ctx, ensureEngine(ctx?.cwd ?? initialCwd)).agent = agent;
		},
		onDevOpsContract(ctx, tools, session) {
			return roleOf(ctx).onContract?.(tools, session);
		},
	});

	function registerSession(ctx, engine) {
		const key = sessionKey(ctx);
		const previous = sessions.get(key);
		if (previous?.engine === engine) return previous;
		if (previous) registry.unregisterSession(previous.engine, previous.subscriberId);
		const { role, cardId } = roleOf(ctx);
		const subscriberId = role === "steward" ? `steward:${randomUUID()}` : roleOf(ctx).subscriberId ?? ctx?.agent?.id ?? ctx?.agentId;
		const session = { engine, subscriberId, role, cardId, pi, agent: ctx?.session?.agent ?? ctx?.agent, pending: [] };
		sessions.set(key, session);
		registry.registerSession(engine, session);
		return session;
	}

	pi.on("session_start", async (_event, ctx) => {
		const { role } = roleOf(ctx);
		if (role === "external") return;
		const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
		const session = registerSession(ctx, liveEngine);
		liveEngine.markNeedsFullResync(session.subscriberId);
		if (role === "steward") {
			rootCtx = ctx;
			await statusWidget.attach(ctx);
			eventBridge.attach();
			installUserAbortCapture(ctx, (reason) => liveEngine.station.onUserAbort(reason));
			if (!goalGuard) goalGuard = createGoalNudgeGuard({ ctx, station: liveEngine.station, report: record, load: options.loadOmp });
			await goalGuard;
			if (shouldRestoreBoard(restored)) {
				restored = true;
				const res = await liveEngine.restoreFromDisk();
				if (shouldQuarantineRestore(res)) {
					// Preserve the corrupt bytes before any persistBoard overwrites board.json.
					try {
						const moved = await storage.quarantineBoard();
						record("restore", new Error(`Corrupt .kanban/board.json quarantined to ${moved}`), { code: res.code });
					} catch (error) {
						record("restore", error, { phase: "quarantine" });
					}
				}
				await storage.publishPeer(liveEngine.station.serializedBoard());
			}
			statusWidget.updateUsage(bindUsageSession(ctx?.sessionManager ?? null).ledger.read(null));
			statusWidget.update(liveEngine.station.snapshot());
			eventBridge.publish(liveEngine.station.snapshot());
		}
	});
	const resyncSession = (_event, ctx) => {
		if (roleOf(ctx).role === "external") return;
		const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
		const session = registerSession(ctx, liveEngine);
		liveEngine.markNeedsFullResync(session.subscriberId);
	};
	pi.on("session_compact", resyncSession);
	pi.on("session_switch", resyncSession);
	for (const event of ["session_branch", "session_clear"]) {
		try { pi.on(event, resyncSession); } catch { /* Optional host event. */ }
	}

	pi.on("message_end", (event, ctx) => {
		// Usage can arrive from any context (hasUI:false subagents included); the
		// widget repaints through the stored steward UI context.
		const usage = messageUsage(event?.message);
		if (!usage) return undefined;
		const identity = roleOf(ctx);
		if (shouldObserveUsage(event.message.stopReason)) identity.onUsage?.(usage);
		const { ledger } = sharedUsage();
		ledger.recordUsage(null, usageSubscriberId(identity, ctx), usage);
		statusWidget.updateUsage(ledger.read(null));
		return undefined;
	});

	pi.on("before_agent_start", (event, ctx) => {
		const identity = roleOf(ctx);
		if (identity.role === "external") return undefined;
		const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
		const { role, subscriberId } = registerSession(ctx, liveEngine);
		const retryContext = buildRetryContext(event);
		const message = registry.drainSession(liveEngine, subscriberId, retryContext);
		if (role !== "steward") return !identity.resuming && message ? { message } : undefined;
		rootCtx = ctx;
		installUserAbortCapture(ctx, (reason) => liveEngine.station.onUserAbort(reason));
		if (shouldRecordUserPrompt(event)) {
			liveEngine.station.onUserPrompt();
		}
		liveEngine.station.onStewardStart();
		return stewardStartResponse(message, liveEngine.stewardSystemPrompt, event?.systemPrompt);
	});

	const commitDelivered = (_event, ctx) => {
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
		const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
		const askedUser = didTurnAskUser(event?.messages);
		liveEngine.station.onStewardEnd({ askedUser });
		return undefined;
	});

	pi.on("session_stop", async (event, ctx) => {
		const { role } = roleOf(ctx);
		if (role !== "steward") return undefined;
		const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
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
			registry.unregisterSession(session.engine, session.subscriberId);
		}
		if ((session?.role ?? roleOf(ctx).role) !== "steward") return;
		const activeGuard = goalGuard;
		goalGuard = null;
		activeGuard?.then((dispose) => dispose()).catch((error) => record("goal-nudge-guard", error));
		runHold.release();
		eventBridge.detach();
		statusWidget.clear();
		await storage?.closePeer();
		if (engine && registry.peekEngine(engineCwd) === engine) registry.clearEngine(engineCwd);
		engine = null;
		restored = false;
	});

	if (typeof pi.registerCommand === "function") {
		pi.registerCommand("kanban", {
			description: "Show Herdchestra 3 Kanban board summary",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
				const text = formatBoardCommandOutput(liveEngine.station, formatKanbanStatusLine);
				ctx?.ui?.notify?.(text, "info");
				return text;
			},
		});
		pi.registerCommand("kanban-pause", {
			description: "Toggle soft pause (stop dispatching new cards; in-flight finish naturally)",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
				const res = liveEngine.station.onPauseToggle("toggle-soft");
				const msg = softPauseMessage(res.enginePaused);
				ctx?.ui?.notify?.(msg, "info");
				return msg;
			},
		});
		pi.registerCommand("kanban-stop", {
			description: "Hard stop: abort all in-flight cards and return them safely to todo",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
				const res = liveEngine.station.onPauseToggle("hard", "Stopped via /kanban-stop.");
				const msg = hardStopMessage(res);
				ctx?.ui?.notify?.(msg, "warning");
				return msg;
			},
		});
		pi.registerCommand("kanban-resume", {
			description: "Resume Kanban board from soft or hard pause",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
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
