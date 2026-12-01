// Process-wide shared registry for Herdchestra 3 host-omp.
//
// In OMP 19.4+, subagents below SUBAGENT_WORKER_THRESHOLD (9) run in-process on
// the main thread. Holding one explicit frozen registry object on `globalThis`
// lets Steward and every Worker/Verifier share the same BoardStation, WriteLock,
// BashLock, and agentId -> { role, cardId, epoch } identity bindings with zero
// hidden module-level WeakMaps.

import { createBashQueue } from "./bash-serialization.mjs";
import { createWriteQueue } from "./write-serialization.mjs";

const REGISTRY_KEY = Symbol.for("herdchestra3.process-registry.v1");
const STATE_KEY = Symbol.for("herdchestra3.process-state.v1");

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
			writeQueue: createWriteQueue(),
			bashQueue: createBashQueue(),
		})
	);
}

export function getProcessRegistry() {
	return (
		globalThis[REGISTRY_KEY] ??
		claim(
			REGISTRY_KEY,
			Object.freeze({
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

				/** Single process-wide singleton bash serialization queue. */
				bashQueue() {
					return getState().bashQueue;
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
