// Process-wide shared registry for Herdchestra 3 host-omp.
//
// In-process Steward and tickets share board state, locks, spawn identities,
// and live delta subscribers. Each separate process has its own owner ID.

import { randomUUID } from "node:crypto";
import { stagedMessage, stageDeltas } from "../domain/session-delta-policy.mjs";
import { renderBaseline } from "./kanban-protocol.mjs";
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
			bindingSessions: new WeakMap(),
			liveSessions: new Map(),
			writeQueue: createWriteQueue(),
		})
	);
}

function isLive(engine, session) {
	const state = getState();
	if (state.liveSessions.get(engine)?.get(session.subscriberId) !== session) return false;
	const { binding, agentId } = session;
	return session.role === "steward" || (state.agentBindings.get(agentId) === binding && Boolean(binding) &&
		!binding.closed && (!binding.isActive || binding.isActive()));
}

function canSend(session) {
	// OMP sendUserMessage can start an idle turn (even with deliverAs: "steer").
	// Native Agent.steer only queues work, and only while a model loop owns it.
	if (session.nativeAgent) return Boolean(session.nativeAgent.state.isStreaming);
	return typeof session.pi?.sendUserMessage === "function" || typeof session.agent?.steer === "function";
}

export function getProcessRegistry() {
	return (
		globalThis[REGISTRY_KEY] ??
		claim(
			REGISTRY_KEY,
			Object.freeze({
				ownerId: OWNER_ID,

				registerSession(engine, session) {
					const state = getState();
					const { binding, agentId } = session;
					if (session.role !== "steward") {
						if (!binding || state.agentBindings.get(agentId) !== binding || binding.closed || (binding.isActive && !binding.isActive())) return false;
						state.bindingSessions.set(binding, session);
					}
					const engines = state.liveSessions;
					let sessions = engines.get(engine);
					if (!sessions) engines.set(engine, sessions = new Map());
					sessions.set(session.subscriberId, session);
					engine.subscribe(session.subscriberId, session.role === "steward" ? "*" : session.cardId);
					return true;
				},
				unregisterSession(engine, subscriberId, expected) {
					const state = getState();
					const sessions = state.liveSessions.get(engine);
					const session = sessions?.get(subscriberId);
					if (!session || (expected && session !== expected)) return;
					sessions.delete(subscriberId);
					if (!sessions.size) state.liveSessions.delete(engine);
					if (state.bindingSessions.get(session.binding) === session) state.bindingSessions.delete(session.binding);
					engine.unsubscribe(subscriberId);
					session.onDetach?.();
				},
				subscribeSession(session, entity) {
					if (session && isLive(session.engine, session)) session.engine.subscribe(session.subscriberId, entity);
				},
				canSteer(engine, subscriberId) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					return session && isLive(engine, session) && session.role !== "steward" && !session.pending.length
						&& canSend(session);
				},
				broadcastDeltas(engine, deliveries) {
					const sessions = getState().liveSessions.get(engine);
					if (!sessions) return;
					for (const { subscriberId, deltas } of deliveries) {
						const session = sessions.get(subscriberId);
						if (!session || !isLive(engine, session) || session.role === "steward") continue;
						const defer = () => {
							if (!isLive(engine, session)) return;
							session.pending.push(...deltas);
							if (session.pending.length > 512) session.pending.splice(0, session.pending.length - 512);
						};
						try {
							if (!canSend(session)) defer();
							else if (!session.nativeAgent && typeof session.pi?.sendUserMessage === "function") {
								Promise.resolve(session.pi.sendUserMessage(deltaText(engine, deltas), { deliverAs: "steer", attribution: "agent" })).catch((error) => {
									defer();
									record("kanban-delta", error, { subscriberId });
								});
							} else {
								(session.nativeAgent ?? session.agent).steer({ role: "custom", customType: "kanban-delta", content: deltaText(engine, deltas), display: false, attribution: "agent", timestamp: Date.now() });
							}
						} catch (error) {
							defer();
							record("kanban-delta", error, { subscriberId });
						}
					}
				},

				async drainSession(engine, storage, subscriberId, retryContext = null) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					if (!session || !isLive(engine, session)) return undefined;
					const renderDelta = (deltas) => deltaText(engine, deltas);
					const unseen = engine.drainDeltas(subscriberId);
					const pending = session.pending.splice(0);
					if (!Array.isArray(unseen)) unseen.baseline = await renderBaseline(engine, storage, unseen.baseline);
					if (!isLive(engine, session)) return undefined;
					const staged = stageDeltas({ staged: session.staged, unseen, pending, retryContext });
					// A non-retry resync is delivered once but deliberately not staged.
					session.staged = retryContext ? staged : null;
					return stagedMessage(staged, renderDelta);
				},
				commitSession(engine, subscriberId) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					if (session && isLive(engine, session)) session.staged = null;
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
					const bindings = getState().agentBindings;
					const previous = bindings.get(agentId);
					if (previous === binding) return;
					if (previous) {
						this.unbindAgent(agentId, previous);
						previous.onSuperseded?.();
					}
					bindings.set(agentId, binding);
				},

				detachAgentSession(binding) {
					const session = getState().bindingSessions.get(binding);
					if (session) this.unregisterSession(session.engine, session.subscriberId, session);
				},

				unbindAgent(agentId, expected) {
					const state = getState();
					const binding = state.agentBindings.get(agentId);
					if (!binding || (expected && binding !== expected)) return;
					binding.closed = true;
					state.agentBindings.delete(agentId);
					this.detachAgentSession(binding);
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
