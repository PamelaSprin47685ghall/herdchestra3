// Process-wide shared registry for Herdchestra 3 host-omp.
//
// In-process Steward and Worker sessions share whiteboard state, per-path write
// locks, spawn identities, and live delta subscribers.

import { randomUUID } from "node:crypto";
import { stagedMessage, stageDeltas } from "../domain/session-delta-policy.mjs";
import { record } from "./diagnostics.mjs";
import { createWriteQueue } from "./write-serialization.mjs";

const REGISTRY_KEY = Symbol.for("herdchestra3.process-registry.v1");
const STATE_KEY = Symbol.for("herdchestra3.process-state.v1");
const OWNER_ID = `${process.pid}-${randomUUID()}`;

function deltaText(engine, deltas) {
	return `[Todo delta]\n${engine.formatYaml(
		deltas.map(({ entity, op, boardRevision, changes }) => ({
			entity,
			op,
			revision: boardRevision,
			...(changes ? { data: changes } : {}),
		})),
	)}`;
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
	return (
		session.role === "steward" ||
		(state.agentBindings.get(agentId) === binding &&
			Boolean(binding) &&
			!binding.closed &&
			(!binding.isActive || binding.isActive()))
	);
}

function canSend(session) {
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
						if (
							!binding ||
							state.agentBindings.get(agentId) !== binding ||
							binding.closed ||
							(binding.isActive && !binding.isActive())
						) {
							return false;
						}
						state.bindingSessions.set(binding, session);
					}
					const engines = state.liveSessions;
					let sessions = engines.get(engine);
					if (!sessions) engines.set(engine, (sessions = new Map()));
					sessions.set(session.subscriberId, session);
					if (session.role === "steward") {
						engine.subscribe(session.subscriberId, "*");
					} else if (Array.isArray(binding?.todos)) {
						for (const id of binding.todos) engine.subscribe(session.subscriberId, id);
					}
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
					if (session && isLive(session.engine, session)) {
						session.engine.subscribe(session.subscriberId, entity);
					}
				},

				canSteer(engine, subscriberId) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					return (
						session &&
						isLive(engine, session) &&
						session.role !== "steward" &&
						!session.pending.length &&
						canSend(session)
					);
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
								Promise.resolve(
									session.pi.sendUserMessage(deltaText(engine, deltas), {
										deliverAs: "steer",
										attribution: "agent",
									}),
								).catch((error) => {
									defer();
									record("todo-delta", error, { subscriberId });
								});
							} else {
								(session.nativeAgent ?? session.agent).steer({
									role: "custom",
									customType: "todo-delta",
									content: deltaText(engine, deltas),
									display: false,
									attribution: "agent",
									timestamp: Date.now(),
								});
							}
						} catch (error) {
							defer();
							record("todo-delta", error, { subscriberId });
						}
					}
				},

				async drainSession(engine, subscriberId, retryContext = null) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					if (!session || !isLive(engine, session)) return undefined;
					const renderDelta = (deltas) => deltaText(engine, deltas);
					const unseen = engine.drainDeltas(subscriberId);
					const pending = session.pending.splice(0);
					if (!isLive(engine, session)) return undefined;
					const staged = stageDeltas({ staged: session.staged, unseen, pending, retryContext });
					session.staged = retryContext ? staged : null;
					return stagedMessage(staged, renderDelta);
				},

				commitSession(engine, subscriberId) {
					const session = getState().liveSessions.get(engine)?.get(subscriberId);
					if (session && isLive(engine, session)) session.staged = null;
				},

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

				writeQueue() {
					return getState().writeQueue;
				},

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

export function resetProcessRegistry() {
	delete globalThis[REGISTRY_KEY];
	delete globalThis[STATE_KEY];
}
