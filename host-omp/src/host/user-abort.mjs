// Captures native Esc / ctx.abort() on the Steward context and triggers a hard
// stop across all active Kanban cards without touching AgentSession prototypes.

import { record } from "./diagnostics.mjs";
import { clearSessionQueues } from "./queue-clear.mjs";

const ABORT_WRAPPED = Symbol("herd3.user-abort-wrapped");

export function installUserAbortCapture(ctx, onUserAbort) {
	if (!ctx || typeof ctx !== "object" || typeof ctx.abort !== "function") return false;
	if (ctx[ABORT_WRAPPED]) return true;
	const original = ctx.abort;
	const wrapped = function abort(...args) {
		try {
			onUserAbort("Aborted by user (Esc).");
		} catch (error) {
			record("user-abort", error);
		}
		// Official handles only; strict agent-then-session order (never fabricated).
		clearSessionQueues(ctx.session, ctx.session?.agent);
		return original.apply(this, args);
	};
	Object.defineProperty(ctx, ABORT_WRAPPED, {
		value: true,
		enumerable: false,
		configurable: true,
	});
	ctx.abort = wrapped;
	return true;
}
