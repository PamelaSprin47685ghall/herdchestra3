// Process-wide shared registry for Herdchestra 3 host-omp.
//
// In-process Steward and tickets share board state, locks, spawn identities,
// and live delta subscribers. Each separate process has its own owner ID.

import { randomUUID } from "node:crypto";
import { record } from "./diagnostics.mjs";
import { createWriteQueue } from "./write-serialization.mjs";

const REGISTRY_KEY = Symbol.for("herdchestra3.process-registry.v1");
const STATE_KEY = Symbol.for("herdchestra3.process-state.v1");
const OWNER_ID = `${process.pid}-${randomUUID()}`;

function deltaText(engine, deltas) {
	return `[Kanban delta]\n${engine.formatYaml(deltas.map(({ entity, op, boardRevision, changes }) => ({ entity, op, revision: boardRevision, ...(op === "updated" ? { changes: Object.fromEntries(Object.entries(changes).filter(([key]) => key !== "updatedAt")) } : {}) })))}`;
}

function claim(key, value) {
	Object.defineProperty(globalThis, key, {
		value,
		enumerable: false,
		configurable: true,
	});
	return value;
}

function getState() {
	return (
		globalThis[STATE_KEY] ??
		claim(STATE_KEY, {
			enginesByCwd: new Map(),
			agentBindings: new Map(),
			liveSessions: new Map(),
			writeQueue: createWriteQueue(),
		})
	);
}

export function getProcessRegistry() {
	return (
		globalThis[REGISTRY_KEY] ??
		claim(
			REGISTRY_KEY,
			Object.freeze({
				ownerId: OWNER_ID,

				registerSession(engine, session) {
					const engines = getState().liveSessions;
					let sessions = engines.get(engine);
					if (!sessions) engines.set(engine, sessions = new Map());
					sessions.set(session.subscriberId, session);
					engine.subscribe(session.subscriberId, session.role === "steward" ? "*" : session.cardId);
				},
				unregisterSession(engine, subscriberId) {
					const engines = getState().liveSessions;
					const sessions = engines.get(engine);
					if (!sessions?.delete(subscriberId)) return;
					if (!sessions.size) engines.delete(engine);
					engine.unsubscribe(subscriberId);
				},
				canSteer(engine, subscriberId) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					return session && session.role !== "steward" && !session.pending.length
						&& (typeof session.pi?.sendUserMessage === "function" || typeof session.agent?.steer === "function");
				},
				broadcastDeltas(engine, deliveries) {
					const sessions = getState().liveSessions.get(engine);
					if (!sessions) return;
					for (const { subscriberId, deltas } of deliveries) {
						const session = sessions.get(subscriberId);
						if (!session) continue;
						const defer = () => {
							if (sessions.get(subscriberId) !== session) return;
							session.pending.push(...deltas);
							if (session.pending.length > 512) session.pending.splice(0, session.pending.length - 512);
						};
						try {
							if (typeof session.pi?.sendUserMessage === "function") {
								Promise.resolve(session.pi.sendUserMessage(deltaText(engine, deltas), { deliverAs: "steer", attribution: "agent" })).catch((error) => {
									defer();
									record("kanban-delta", error, { subscriberId });
								});
							} else if (typeof session.agent?.steer === "function") {
								session.agent.steer({ role: "custom", customType: "kanban-delta", content: deltaText(engine, deltas), display: false, attribution: "agent", timestamp: Date.now() });
							} else defer();
						} catch (error) {
							defer();
							record("kanban-delta", error, { subscriberId });
						}
					}
				},

				drainSession(engine, subscriberId, retryContext = null) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					if (!session) return undefined;
					const formatStaged = (staged) => {
						if (!staged) return undefined;
						if (staged.baseline !== null) {
							return { customType: "kanban-delta", content: `[Kanban baseline]\n${staged.baseline}${staged.deltas.length ? `\n${deltaText(engine, staged.deltas)}` : ""}`, display: false, attribution: "agent" };
						}
						if (!staged.deltas.length) return undefined;
						return { customType: "kanban-delta", content: deltaText(engine, staged.deltas), display: false, attribution: "agent" };
					};
					const mergeDeltas = (existing, incoming) => {
						const bySeq = new Map();
						for (const item of existing) bySeq.set(item.seq, item);
						for (const item of incoming) bySeq.set(item.seq, item);
						return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
					};
					const isPolicyRetry = Boolean(
						retryContext &&
						session.staged &&
						session.staged.prompt === retryContext.prompt &&
						session.staged.systemPromptSig !== retryContext.systemPromptSig,
					);
					const unseen = engine.drainDeltas(subscriberId);
					const pending = session.pending.splice(0);
					let staged = isPolicyRetry ? session.staged : null;
					if (!Array.isArray(unseen)) {
						staged = {
							baseline: unseen.baseline,
							deltas: mergeDeltas(unseen.deltas, pending),
							prompt: retryContext?.prompt ?? null,
							systemPromptSig: retryContext?.systemPromptSig ?? null,
						};
					} else if (unseen.length || pending.length) {
						staged = {
							baseline: staged?.baseline ?? null,
							deltas: mergeDeltas(staged?.deltas ?? [], [...unseen, ...pending]),
							prompt: retryContext?.prompt ?? null,
							systemPromptSig: retryContext?.systemPromptSig ?? null,
						};
					} else if (staged && retryContext) {
						staged = { ...staged, systemPromptSig: retryContext.systemPromptSig };
					}
					session.staged = retryContext ? staged : null;
					return formatStaged(staged);
				},
				commitSession(engine, subscriberId) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					if (session) session.staged = null;
				},
				/** First-writer-wins engine slot per canonical project cwd. */
				engineFor(cwd, create) {
					const key = typeof cwd === "string" && cwd.trim() ? cwd.trim() : "<default>";
					const map = getState().enginesByCwd;
					if (map.has(key)) return map.get(key);
					if (typeof create !== "function") return null;
					const created = create();
					map.set(key, created);
					return created;
				},

				peekEngine(cwd) {
					const key = typeof cwd === "string" && cwd.trim() ? cwd.trim() : "<default>";
					return getState().enginesByCwd.get(key) ?? null;
				},

				clearEngine(cwd) {
					const key = typeof cwd === "string" && cwd.trim() ? cwd.trim() : "<default>";
					getState().enginesByCwd.delete(key);
				},

				/** Single process-wide per-path write serialization queue. */
				writeQueue() {
					return getState().writeQueue;
				},

				/** Bind one spawned subagent id to its Kanban card role & epoch. */
				bindAgent(agentId, binding) {
					if (typeof agentId !== "string" || !agentId) return;
					getState().agentBindings.set(agentId, binding);
				},

				unbindAgent(agentId) {
					if (typeof agentId !== "string" || !agentId) return;
					getState().agentBindings.delete(agentId);
				},

				bindingOf(agentId) {
					if (typeof agentId !== "string" || !agentId) return null;
					return getState().agentBindings.get(agentId) ?? null;
				},
			}),
		)
	);
}

/** Tests only: clear all slots so each test runs in an isolated process view. */
export function resetProcessRegistry() {
	delete globalThis[REGISTRY_KEY];
	delete globalThis[STATE_KEY];
}
