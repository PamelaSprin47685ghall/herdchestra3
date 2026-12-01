// Drop stranded steering/follow-up messages through OMP's official handles.
//
// Order is strict: `agent.clearAllQueues()` then `session.clearQueue()`. Only
// handles that are present are called; nothing is patched or fabricated.

import { record } from "./diagnostics.mjs";

/**
 * @param {object|null|undefined} session AgentSession-like handle (may carry `.agent`).
 * @param {object|null|undefined} agent Agent handle; defaults to `session.agent`.
 * @returns {string[]} The handles that were invoked, in call order.
 */
export function clearSessionQueues(session, agent = session?.agent) {
	const called = [];
	if (typeof agent?.clearAllQueues === "function") {
		try {
			agent.clearAllQueues();
			called.push("agent");
		} catch (error) {
			record("queue-clear", error, { handle: "agent" });
		}
	}
	if (typeof session?.clearQueue === "function") {
		try {
			session.clearQueue();
			called.push("session");
		} catch (error) {
			record("queue-clear", error, { handle: "session" });
		}
	}
	return called;
}
