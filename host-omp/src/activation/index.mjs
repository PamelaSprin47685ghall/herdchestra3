// Pure mechanical composition root for Herdchestra 3 host-omp.
//
// Imports ONLY `{ createEngine }` from `"herdchestra3"` (enforced by boundary ratchet).
// Wires the `todo://` virtual whiteboard, universal `input` -> `F-xxx` capture,
// official `.jsonl` session journal, Worker task runner, and commands.

import { randomUUID } from "node:crypto";
import path from "node:path";
import { createEngine } from "herdchestra3";
import {
	addChineseReminder,
	chineseEnv,
	defaultModelEnv,
	didTurnAbort,
	didTurnAskUser,
	formatBoardCommandOutput,
	hardStopMessage,
	resumeMessage,
	retryContext as buildRetryContext,
	roleOf as pureRoleOf,
	sessionKey,
	shouldObserveUsage,
	shouldRecordUserPrompt,
	softPauseMessage,
	stewardStartResponse,
	wakeCapability,
} from "../domain/activation-policy.mjs";
import { documentError } from "../domain/tool-document-policy.mjs";
import { formatDiagnostics, record, snapshot as diagSnapshot } from "../host/diagnostics.mjs";
import { createGoalNudgeGuard } from "../host/goal-nudge-guard.mjs";
import { installInputBridge } from "../host/input-bridge.mjs";
import { appendSessionJournal, readSessionJournal } from "../host/journal.mjs";
import { createKanbanEventBridge } from "../host/kanban-events.mjs";
import { getProcessRegistry } from "../host/process-registry.mjs";
import { clearSessionQueues } from "../host/queue-clear.mjs";
import { createRunHold } from "../host/run-hold.mjs";
import { createStatusWidget, formatKanbanStatusLine } from "../host/status-widget.mjs";
import { createTaskRunner, hasRunSubprocess } from "../host/task-runner.mjs";
import { installToolGate } from "../host/tool-gate.mjs";
import { installUserAbortBridge } from "../host/user-abort.mjs";
import { messageUsage, persistTaskUsage, readBranchUsage } from "../host/usage.mjs";
import { wireHostDiagnosis } from "./diagnosis.mjs";

const externalWorker = Object.freeze({ role: "external" });

function assistantTextOf(message) {
	if (!message || message.role !== "assistant") return null;
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return null;
	const parts = message.content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text);
	return parts.length > 0 ? parts.join("\n") : null;
}

export function wireExtension(pi, env = process.env, options = {}) {
	const registry = options.registry ?? getProcessRegistry();
	const writeQueue = registry.writeQueue();
	const statusWidget = createStatusWidget();

	let rootCtx = null;
	let engine = null;
	let engineCwd = null;
	let hydratedBranchKey = null;
	let goalGuard = null;
	let journalWrites = Promise.resolve();
	let usageWrites = Promise.resolve();
	const sessions = new Map();
	const managerToCtx = new WeakMap();

	const sessionFor = (ctx) => sessions.get(sessionKey(ctx));
	const getRootContext = () => rootCtx;

	const bindingKeys = new WeakMap();
	const agentIdOf = (ctx) => ctx?.agent?.id ?? ctx?.agentId;
	const previousBinding = (ctx) => {
		const key = sessionKey(ctx);
		return key && typeof key === "object" ? bindingKeys.get(key) : sessionFor(ctx)?.binding;
	};
	const canonicalCwd = (cwd) => path.resolve(cwd || process.cwd());
	const cwdOf = (ctx) => {
		const manager = ctx?.sessionManager;
		const recorded = manager?.getRecordedCwd?.() ?? manager?.getCwd?.();
		return canonicalCwd(typeof recorded === "string" && recorded ? recorded : ctx?.cwd);
	};
	const isWorker = (ctx) =>
		Boolean(previousBinding(ctx)) || /^W-\d+-worker(?:-\d+)?$/.test(agentIdOf(ctx) ?? "");
	const roleOf = (ctx) => {
		const binding = registry.bindingOf(agentIdOf(ctx));
		const previous = previousBinding(ctx);
		if (
			binding &&
			(!binding.accepts || binding.accepts(ctx)) &&
			(!previous || previous === binding || binding.resumes?.(sessionKey(ctx)))
		) {
			return binding;
		}
		return isWorker(ctx) ? externalWorker : pureRoleOf(ctx, registry);
	};
	const guardStage = (ctx) => {
		const identity = roleOf(ctx);
		if (identity.isActive ? identity.isActive() : identity.role !== "external" || !isWorker(ctx)) return true;
		ctx?.abort?.();
		return false;
	};

	const runHold = createRunHold({
		getRootContext,
		onExternalCancel: (reason) => engine?.station?.onUserAbort(reason),
	});
	const userAbortBridge = installUserAbortBridge({ pi, loadOmp: options.loadOmp });
	const eventBridge = createKanbanEventBridge(pi, () => engine?.station ?? null);
	const resolveDefaultModel = () =>
		defaultModelEnv(env) ?? (rootCtx?.model ? `${rootCtx.model.provider}/${rootCtx.model.id}` : null);

	const taskRunner = createTaskRunner({
		pi,
		registry,
		getRootContext,
		getMcpManager: options.getMcpManager,
		getDefaultModel: resolveDefaultModel,
		getBoardCwd: (cwd) => cwd ?? engineCwd,
		runSubprocessOverride: options.runSubprocess ?? null,
		extensionPath: options.extensionPath,
		async onUsage({ owner, agentId, usage }) {
			const pending = usageWrites.then(() => persistTaskUsage(owner, agentId, usage));
			usageWrites = pending.catch(() => {});
			if (!(await pending)) return;
			if (rootCtx?.sessionManager?.getSessionId?.() === owner.sessionId) {
				statusWidget.updateUsage(readBranchUsage(rootCtx.sessionManager));
			}
			pi.events?.emit?.("session:usage-changed", { sessionId: owner.sessionId });
		},
	});

	function engineForContext(ctx) {
		const identity = roleOf(ctx);
		if (identity?.engine) return identity.engine;
		return ensureEngine(cwdOf(ctx));
	}

	function ensureEngine(cwd) {
		const effectiveCwd = canonicalCwd(cwd);
		if (engine && engineCwd === effectiveCwd) return engine;
		engineCwd = effectiveCwd;
		let selfEngine = null;
		engine = registry.engineFor(effectiveCwd, () => {
			const maxConcurrent = Number.parseInt(env?.HERD_MAX_CONCURRENT ?? "", 10);
			const limits = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? { maxConcurrent } : null;
			const created = createEngine({
				chinese: chineseEnv(env),
				defaultModel: resolveDefaultModel,
				limits,
				ownerId: registry.ownerId,
				onDelta: (deliveries) => registry.broadcastDeltas(registry.peekEngine(effectiveCwd) ?? created, deliveries),
				canDeliverDelta: (subscriberId) =>
					registry.canSteer(registry.peekEngine(effectiveCwd) ?? created, subscriberId),
				coalesceWakeMs: options.coalesceWakeMs ?? 50,
				host: {
					session: {
						roleOf,
						isInteractive: () => Boolean(rootCtx?.hasUI),
					},
					task: {
						run: (spec) => taskRunner.run(spec, { cwd: effectiveCwd, engine: selfEngine ?? created }),
					},
					steward: {
						async wake(prompt) {
							const capability = wakeCapability(pi);
							if (!capability.ok) return capability;
							if ((selfEngine ?? created).station.snapshot().globalPause) {
								return { ok: false, error: "Todo whiteboard is paused." };
							}
							await pi.sendUserMessage(prompt, { deliverAs: "followUp" });
							return { ok: true };
						},
					},
					journal: {
						appendEntry(entry) {
							const manager = rootCtx?.sessionManager ?? null;
							const sessionId = manager?.getSessionId?.() ?? null;
							const owner = {
								manager,
								sessionId,
								file: manager?.getSessionFile?.() ?? null,
								pi,
							};
							// Fast synchronous commit when the live root sessionManager owns the journal.
							if (manager && typeof manager.appendCustomEntry === "function") {
								const currentId = typeof manager.getSessionId === "function" ? manager.getSessionId() : sessionId;
								if (!sessionId || currentId === sessionId) {
									return appendSessionJournal(owner, entry);
								}
							}
							const pending = journalWrites.then(() => appendSessionJournal(owner, entry));
							journalWrites = pending.catch(() => {});
							return pending;
						},
					},
					runHold: {
						sync: (active) => runHold.sync(active),
					},
					ui: {
						publishBoard(snapshot) {
							statusWidget.update(snapshot);
							eventBridge.publish(snapshot);
						},
						publishWorkerLog(payload) {
							eventBridge.recordWorkerLog(payload);
						},
					},
					report: {
						record,
					},
				},
			});
			selfEngine = created;
			return created;
		});
		selfEngine = engine;
		return engine;
	}

	function branchSignatureOf(manager, cwd) {
		if (!manager) return `cwd:${cwd}`;
		const sid = manager.getSessionId?.() ?? "anon";
		const leaf = manager.getLeafId?.() ?? "root";
		return `${cwd}:${sid}:${leaf}`;
	}

	function hydrateSessionBranch(ctx, liveEngine, { force = false } = {}) {
		const manager = ctx?.sessionManager;
		if (!manager) return;
		const targetCwd = cwdOf(ctx);
		const sig = branchSignatureOf(manager, targetCwd);
		if (!force && hydratedBranchKey === sig) return;
		const { branchEntries, allEntries } = readSessionJournal(manager);
		// Only hydrate when forcing (session_start/switch/branch/clear/compact) or when
		// the engine sits at revision 0 against a non-empty journal.
		if (force || (liveEngine.station.revision() === 0 && (branchEntries.length > 0 || allEntries.length > 0))) {
			liveEngine.station.hydrateFromBranch({ branchEntries, allEntries });
		}
		hydratedBranchKey = sig;
	}

	const initialCwd = options.cwd ?? process.cwd();
	const bootEngine = ensureEngine(initialCwd);

	for (const tool of bootEngine.tools) {
		pi.registerTool({
			...tool,
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const liveEngine = engineForContext(ctx);
				const liveTool = liveEngine.tools.find((t) => t.name === tool.name) ?? tool;
				if (!guardStage(ctx)) return documentError("This Worker stage is no longer active.");
				return liveTool.execute(toolCallId, params, signal, onUpdate, ctx);
			},
		});
	}

	wireHostDiagnosis(pi, {
		roleOf,
		hasRunner: () => hasRunSubprocess(pi, options.runSubprocess ?? null),
	});

	const inputBridge = installInputBridge({
		pi,
		roleOf,
		loadOmp: options.loadOmp,
		async captureFactForContext(ctx, rawText) {
			if (ctx?.sessionManager && typeof ctx.sessionManager === "object") {
				managerToCtx.set(ctx.sessionManager, ctx);
			}
			rootCtx = ctx ?? rootCtx;
			const liveEngine = ensureEngine(cwdOf(ctx));
			hydrateSessionBranch(ctx, liveEngine);
			const res = liveEngine.station.recordUserFact(rawText);
			if (!res.ok) return null;
			hydratedBranchKey = branchSignatureOf(ctx?.sessionManager, cwdOf(ctx));
			return res.deltaText;
		},
		async captureFactForSessionManager(sessionManager, rawText) {
			const ctx = managerToCtx.get(sessionManager) ?? (rootCtx?.sessionManager === sessionManager ? rootCtx : null);
			if (!ctx || roleOf(ctx).role !== "steward") return null;
			const liveEngine = ensureEngine(cwdOf(ctx));
			hydrateSessionBranch(ctx, liveEngine);
			const res = liveEngine.station.recordUserFact(rawText);
			if (!res.ok) return null;
			hydratedBranchKey = branchSignatureOf(sessionManager, cwdOf(ctx));
			return res.deltaText;
		},
	});

	installToolGate({
		pi,
		roleOf,
		writeQueue,
		guardStage,
		loadOmp: options.loadOmp,
		protocolFor(ctx) {
			const liveEngine = engineForContext(ctx);
			const live = sessionFor(ctx);
			const identity = roleOf(ctx);
			return {
				engine: liveEngine,
				subscriberId: live?.subscriberId ?? identity?.subscriberId ?? null,
				sessionKey: live?.subscriberId ?? identity?.workerId ?? identity?.role ?? "steward",
			};
		},
		onAgent(ctx, agent, session) {
			roleOf(ctx).onAgent?.(agent, session);
			const live = registerSession(ctx, engineForContext(ctx));
			if (live) {
				live.agent = agent;
				if (session?.agent?.state && typeof agent?.steer === "function") live.nativeAgent = agent;
			}
		},
		onStageContract(ctx, tools, session) {
			return roleOf(ctx).onContract?.(tools, session);
		},
	});

	function registerSession(ctx, liveEngine) {
		const key = sessionKey(ctx);
		const identity = roleOf(ctx);
		const { role } = identity;
		const workerId = identity.workerId ?? identity.cardId ?? null;
		if (role === "external") return null;
		const binding = role === "steward" ? null : identity;
		const previous = sessions.get(key);
		if (previous?.engine === liveEngine && previous.binding === binding) return previous;
		if (previous) registry.unregisterSession(previous.engine, previous.subscriberId, previous);
		const agentId = agentIdOf(ctx);
		const subscriberId = binding ? (binding.subscriberId ?? agentId) : `steward:${randomUUID()}`;
		const session = {
			engine: liveEngine,
			subscriberId,
			role,
			workerId,
			binding,
			agentId,
			pi,
			agent: ctx?.session?.agent ?? ctx?.agent,
			pending: [],
			onDetach() {
				if (sessions.get(key) === session) sessions.delete(key);
			},
		};
		if (!registry.registerSession(liveEngine, session)) return null;
		if (binding && key && typeof key === "object") bindingKeys.set(key, binding);
		sessions.set(key, session);
		return session;
	}

	pi.on("session_start", async (_event, ctx) => {
		const { role } = roleOf(ctx);
		if (role === "external") return;
		const targetCwd = cwdOf(ctx);
		const liveEngine = engineForContext(ctx);
		const session = registerSession(ctx, liveEngine);
		if (!session) return;
		liveEngine.markNeedsFullResync(session.subscriberId);
		if (role === "steward") {
			rootCtx = ctx;
			if (ctx?.sessionManager && typeof ctx.sessionManager === "object") {
				managerToCtx.set(ctx.sessionManager, ctx);
			}
			await inputBridge.ready;
			await userAbortBridge.ready;
			await statusWidget.attach(ctx);
			eventBridge.attach();
			userAbortBridge.attach(ctx, (reason) => liveEngine.station.onUserAbort(reason));
			if (!goalGuard) {
				goalGuard = createGoalNudgeGuard({
					ctx,
					station: liveEngine.station,
					report: record,
					load: options.loadOmp,
				});
			}
			await goalGuard;
			hydrateSessionBranch(ctx, ensureEngine(targetCwd), { force: true });
			statusWidget.updateUsage(readBranchUsage(ctx?.sessionManager));
			statusWidget.update(liveEngine.station.snapshot());
			eventBridge.publish(liveEngine.station.snapshot());
		}
	});

	const resyncSession = (_event, ctx) => {
		if (roleOf(ctx).role === "external") return;
		const liveEngine = engineForContext(ctx);
		const session = registerSession(ctx, liveEngine);
		if (session) liveEngine.markNeedsFullResync(session.subscriberId);
	};

	const refreshSession = async (event, ctx) => {
		const targetCwd = cwdOf(ctx);
		resyncSession(event, ctx);
		if (roleOf(ctx).role === "steward") {
			rootCtx = ctx;
			if (ctx?.sessionManager && typeof ctx.sessionManager === "object") {
				managerToCtx.set(ctx.sessionManager, ctx);
			}
			const liveEngine = ensureEngine(targetCwd);
			userAbortBridge.attach(ctx, (reason) => liveEngine.station.onUserAbort(reason));
			// On compact, branch state in memory is already current; on switch/branch/clear, rehydrate from branch!
			const shouldForceHydrate = event?.type !== "session_compact";
			if (shouldForceHydrate) {
				hydrateSessionBranch(ctx, liveEngine, { force: true });
			}
			statusWidget.updateUsage(readBranchUsage(ctx?.sessionManager));
			statusWidget.update(liveEngine.station.snapshot());
			eventBridge.publish(liveEngine.station.snapshot());
			return statusWidget.attach(ctx);
		}
		return undefined;
	};

	pi.on("session_compact", refreshSession);
	pi.on("session_switch", refreshSession);
	for (const event of ["session_branch", "session_clear"]) {
		try {
			pi.on(event, refreshSession);
		} catch {
			/* Optional host event. */
		}
	}

	pi.on("message_end", (event, ctx) => {
		const identity = roleOf(ctx);
		if (event?.message?.role === "assistant") {
			identity.onAssistantText?.(assistantTextOf(event.message));
			if (identity.role === "steward" && event.message.stopReason === "aborted") {
				clearSessionQueues(ctx?.session, ctx?.session?.agent ?? ctx?.agent);
				ensureEngine(cwdOf(ctx)).station.onUserAbort("Aborted by user (Esc).");
			}
		}
		const usage = messageUsage(event?.message);
		if (!usage) return undefined;
		if (shouldObserveUsage(event.message.stopReason)) identity.onUsage?.(usage);
		if (identity.role === "steward") statusWidget.updateUsage(readBranchUsage(ctx.sessionManager));
		return undefined;
	});

	const refreshCommittedUsage = (_event, ctx) => {
		if (roleOf(ctx).role === "steward") statusWidget.updateUsage(readBranchUsage(ctx.sessionManager));
	};
	pi.on("turn_end", refreshCommittedUsage);

	pi.on("before_agent_start", async (event, ctx) => {
		if (!guardStage(ctx)) return undefined;
		const identity = roleOf(ctx);
		if (identity.role === "external") return undefined;
		const liveEngine = engineForContext(ctx);
		const live = registerSession(ctx, liveEngine);
		if (!live) return undefined;
		const { role, subscriberId } = live;
		// OMP discards hook output during revival replay; the actual follow-up has its own hook.
		if (role === "worker" && event?.reason === "revive") return undefined;
		const retryContext = buildRetryContext(event);
		const message = await registry.drainSession(liveEngine, subscriberId, retryContext);
		if (!guardStage(ctx) || (role !== "steward" && roleOf(ctx) !== identity)) return undefined;
		if (role !== "steward") {
			const workerMessage = addChineseReminder(message, liveEngine.station.chineseReminder());
			return workerMessage ? { message: workerMessage } : undefined;
		}
		rootCtx = ctx;
		if (ctx?.sessionManager && typeof ctx.sessionManager === "object") {
			managerToCtx.set(ctx.sessionManager, ctx);
		}
		userAbortBridge.attach(ctx, (reason) => liveEngine.station.onUserAbort(reason));
		if (typeof event?.prompt === "string") {
			inputBridge.consumeMinted(event.prompt);
		}
		if (shouldRecordUserPrompt(event)) {
			liveEngine.station.onUserPrompt();
		}
		liveEngine.station.onStewardStart();
		return stewardStartResponse(
			addChineseReminder(message, liveEngine.station.chineseReminder()),
			liveEngine.stewardSystemPrompt,
			event?.systemPrompt,
		);
	});

	const commitDelivered = (_event, ctx) => {
		roleOf(ctx).onAdmission?.();
		const session = sessionFor(ctx);
		if (session) registry.commitSession(session.engine, session.subscriberId);
	};
	for (const event of ["agent_start", "turn_start"]) {
		try {
			pi.on(event, commitDelivered);
		} catch {
			/* Optional host event. */
		}
	}

	pi.on("agent_end", (event, ctx) => {
		commitDelivered(event, ctx);
		refreshCommittedUsage(event, ctx);
		const { role } = roleOf(ctx);
		if (role !== "steward") return undefined;
		const liveEngine = ensureEngine(cwdOf(ctx));
		const askedUser = didTurnAskUser(event?.messages);
		const aborted = didTurnAbort(event?.messages);
		if (aborted) {
			clearSessionQueues(ctx?.session, ctx?.session?.agent ?? ctx?.agent);
			liveEngine.station.onUserAbort("Aborted by user (Esc).");
		}
		liveEngine.station.onStewardEnd({ askedUser, aborted });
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
		inputBridge.dispose();
		userAbortBridge.dispose();
		const activeGuard = goalGuard;
		goalGuard = null;
		activeGuard?.then((dispose) => dispose()).catch((error) => record("goal-nudge-guard", error));
		runHold.release();
		eventBridge.detach();
		statusWidget.clear();
		rootCtx = null;
		await journalWrites.catch(() => {});
		if (engine && registry.peekEngine(engineCwd) === engine) registry.clearEngine(engineCwd);
		hydratedBranchKey = null;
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
		const summaryHandler = (_args, ctx) => {
			const liveEngine = ensureEngine(cwdOf(ctx));
			const text = formatBoardCommandOutput(liveEngine.station, formatKanbanStatusLine);
			ctx?.ui?.notify?.(text, "info");
			return text;
		};
		const pauseHandler = (_args, ctx) => {
			const liveEngine = ensureEngine(cwdOf(ctx));
			const res = liveEngine.station.onPauseToggle("toggle-soft");
			const msg = softPauseMessage(res.enginePaused);
			ctx?.ui?.notify?.(msg, "info");
			return msg;
		};
		const stopHandler = (_args, ctx) => {
			const liveEngine = ensureEngine(cwdOf(ctx));
			const res = liveEngine.station.onPauseToggle("hard", "Stopped via operator command.");
			const msg = hardStopMessage(res);
			ctx?.ui?.notify?.(msg, "warning");
			return msg;
		};
		const resumeHandler = (_args, ctx) => {
			const liveEngine = ensureEngine(cwdOf(ctx));
			const res = liveEngine.station.onPauseToggle("resume");
			const msg = resumeMessage(res);
			ctx?.ui?.notify?.(msg, "info");
			return msg;
		};
		const diagHandler = (_args, ctx) => {
			const entries = diagSnapshot();
			const text = entries.length > 0 ? formatDiagnostics(entries) : "No diagnostics recorded.";
			ctx?.ui?.notify?.(text, "info");
			return text;
		};

		pi.registerCommand("kanban", { description: "Show Herdchestra 3 Todo whiteboard summary", handler: summaryHandler });
		pi.registerCommand("kanban-pause", { description: "Toggle soft pause on Todo whiteboard", handler: pauseHandler });
		pi.registerCommand("kanban-stop", { description: "Hard stop all running Workers", handler: stopHandler });
		pi.registerCommand("kanban-resume", { description: "Resume Todo whiteboard from pause/stop", handler: resumeHandler });
		pi.registerCommand("kanban-diag", { description: "Show recent 64-entry diagnostics", handler: diagHandler });
	}

	return Object.freeze({
		engine: bootEngine,
		registry,
		writeQueue,
		runHold,
		statusWidget,
		eventBridge,
		inputBridge,
	});
}
