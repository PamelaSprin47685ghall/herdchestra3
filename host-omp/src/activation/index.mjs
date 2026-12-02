// Pure mechanical composition root for herdchestra3-host-omp.
//
// Imports ONLY `{ createEngine }` from `"herdchestra3"` (enforced by ratchet).
// Instantiates host adapters and wires native Kanban tools, hooks, and commands.

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { createEngine } from "herdchestra3";
import { formatDiagnostics, record, snapshot as diagSnapshot } from "../host/diagnostics.mjs";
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

// Restore failures that mean the persisted bytes are unusable (not a transient I/O error).
const CORRUPT_BOARD_CODES = new Set(["INVALID_JSON", "INVALID_BOARD", "UNSUPPORTED_VERSION"]);

const WAKE_MARKER = "[Kanban ";

function isKanbanWakePrompt(text) {
	return typeof text === "string" && text.startsWith(WAKE_MARKER);
}

function didTurnAskUser(messages) {
	if (!Array.isArray(messages)) return false;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		if (msg.role === "toolResult" && msg.toolName === "ask") return true;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block?.type === "toolCall" && block.name === "ask") return true;
			}
		}
		if (msg.role === "user") break;
	}
	return false;
}

function formatBoardCommandOutput(station) {
	const view = station.boardView({ includeArchived: true });
	const snap = station.snapshot();
	const lines = [formatKanbanStatusLine(snap)];
	if (snap.globalPause || snap.enginePaused) {
		lines.push(`State: ${snap.globalPause ? "STOPPED" : "SOFT-PAUSED"}${snap.pauseReason ? ` (${snap.pauseReason})` : ""}`);
	}
	lines.push(`Budget: ${snap.turnCardsEmitted}/${snap.limits.maxCards} cards | Resurrections: ${snap.resurrectionsThisTurn}/${snap.limits.maxResurrections} | maxGen=${snap.limits.maxGen} | maxConcurrent=${snap.limits.maxConcurrent}`);
	for (const col of ["triage", "todo", "in-progress", "in-review", "done", "blocked", "yielded", "cancelled"]) {
		const entries = view.columns[col] ?? [];
		if (entries.length === 0) continue;
		lines.push(`\n${col.toUpperCase()} (${entries.length}):`);
		for (const item of entries) {
			const extra = col === "triage"
				? `[${item.kind}${item.fromCardId ? ` from ${item.fromCardId}` : ""}]`
				: `[gen=${item.gen} rev=${item.revisions}]`;
			const usage = item.contextUsage?.percent == null ? "" : ` · context ${item.contextUsage.percent}%`;
			lines.push(`  - ${item.id} ${extra} ${item.title}${usage}`);
		}
	}
	return lines.join("\n");
}

function systemPromptSignature(systemPrompt) {
	if (!Array.isArray(systemPrompt)) return "";
	return createHash("sha256").update(JSON.stringify(systemPrompt)).digest("hex").slice(0, 16);
}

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
	const sessionKey = (ctx) => ctx?.sessionManager ?? ctx?.agent?.id ?? ctx?.agentId;
	const sessionFor = (ctx) => sessions.get(sessionKey(ctx));

	const getRootContext = () => rootCtx;

	const roleOf = (ctx) => {
		const agentId = ctx?.agent?.id ?? ctx?.agentId ?? null;
		const binding = agentId ? registry.bindingOf(agentId) : null;
		if (binding) {
			return binding;
		}
		if (ctx?.agent?.kind && ctx.agent.kind !== "main") {
			return { role: "external", cardId: null, epoch: null, onTerminal: null };
		}
		return { role: "steward", cardId: null, epoch: null, onTerminal: null };
	};

	const runHold = createRunHold({ getRootContext });
	const eventBridge = createKanbanEventBridge(pi, () => engine?.station ?? null);
	const taskRunner = createTaskRunner({
		pi,
		registry,
		getRootContext,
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
							if (typeof pi?.sendUserMessage !== "function") {
								return { ok: false, error: "Host does not support pi.sendUserMessage." };
							}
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
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
				const liveTool = liveEngine.tools.find((t) => t.name === tool.name) ?? tool;
				const result = await liveTool.execute(toolCallId, params, signal, onUpdate, ctx);
				if (result && !result.isError && result.details?.stopLoop === true) {
					const identity = roleOf(ctx);
					identity.onTerminal?.();
				}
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
			roleOf(ctx).onContract?.(tools, session);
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
			if (!restored) {
				restored = true;
				const res = await liveEngine.restoreFromDisk();
				if (res && res.ok === false && CORRUPT_BOARD_CODES.has(res.code)) {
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
		if (event.message.stopReason !== "aborted" && event.message.stopReason !== "error") identity.onUsage?.(usage);
		const { ledger } = sharedUsage();
		ledger.recordUsage(null, identity.subscriberId ?? ctx?.agent?.id ?? ctx?.agentId ?? null, usage);
		statusWidget.updateUsage(ledger.read(null));
		return undefined;
	});

	pi.on("before_agent_start", (event, ctx) => {
		const identity = roleOf(ctx);
		if (identity.role === "external") return undefined;
		const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
		const { role, subscriberId } = registerSession(ctx, liveEngine);
		const isPrompt = event?.reason !== "revive" && typeof event?.prompt === "string";
		const retryContext = isPrompt
			? { prompt: event.prompt, systemPromptSig: systemPromptSignature(event?.systemPrompt) }
			: null;
		const message = registry.drainSession(liveEngine, subscriberId, retryContext);
		if (role !== "steward") return !identity.resuming && message ? { message } : undefined;
		rootCtx = ctx;
		installUserAbortCapture(ctx, (reason) => liveEngine.station.onUserAbort(reason));
		if (isPrompt && event.prompt.trim() && !isKanbanWakePrompt(event.prompt)) {
			liveEngine.station.onUserPrompt();
		}
		liveEngine.station.onStewardStart();
		const baseSystem = Array.isArray(event?.systemPrompt) ? event.systemPrompt : [];
		return {
			...(message ? { message } : {}),
			systemPrompt: [...baseSystem, liveEngine.stewardSystemPrompt],
		};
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
				const text = formatBoardCommandOutput(liveEngine.station);
				ctx?.ui?.notify?.(text, "info");
				return text;
			},
		});
		pi.registerCommand("kanban-pause", {
			description: "Toggle soft pause (stop dispatching new cards; in-flight finish naturally)",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
				const res = liveEngine.station.onPauseToggle("toggle-soft");
				const msg = res.enginePaused
					? "Kanban soft-paused: running cards will finish, no new cards dispatched."
					: "Kanban resumed.";
				ctx?.ui?.notify?.(msg, "info");
				return msg;
			},
		});
		pi.registerCommand("kanban-stop", {
			description: "Hard stop: abort all in-flight cards and return them safely to todo",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
				const res = liveEngine.station.onPauseToggle("hard", "Stopped via /kanban-stop.");
				const msg = `Kanban hard-stopped (${res.affectedCardIds.length} in-flight card(s) returned to todo). Run /kanban-resume to continue.`;
				ctx?.ui?.notify?.(msg, "warning");
				return msg;
			},
		});
		pi.registerCommand("kanban-resume", {
			description: "Resume Kanban board from soft or hard pause",
			handler: (_args, ctx) => {
				const liveEngine = ensureEngine(ctx?.cwd ?? initialCwd);
				const res = liveEngine.station.onPauseToggle("resume");
				const msg = `Kanban resumed (dispatched: ${res.dispatched.length}).`;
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
