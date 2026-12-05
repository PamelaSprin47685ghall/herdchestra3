// Captures native Esc / abort across ALL OMP surfaces (TUI Esc -> AgentSession.abort,
// RPC abort, Web UI abort, and extension ctx.abort) scoped strictly to registered
// root Steward sessions so Worker aborts never falsely trigger global user pause.

import { record } from "./diagnostics.mjs";
import { clearSessionQueues } from "./queue-clear.mjs";

const ABORT_WRAPPED = Symbol("herd3.user-abort-wrapped");
const SESSION_ABORT_PATCH = Symbol.for("herdchestra3.agent-session-abort-patch");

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
		clearSessionQueues(ctx.session, ctx.session?.agent ?? ctx.agent);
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

export function installUserAbortBridge({
	pi,
	loadOmp = () => import("@oh-my-pi/pi-coding-agent"),
} = {}) {
	const handlersByManager = new Map();
	let patchRegistration = null;
	let disposed = false;

	async function ensurePrototypePatch() {
		if (disposed || patchRegistration) return;
		try {
			const mod = pi?.pi?.AgentSession ? pi.pi : await loadOmp();
			const proto = mod?.AgentSession?.prototype;
			if (!proto || typeof proto.abort !== "function") return;

			let patch = proto[SESSION_ABORT_PATCH];
			if (!patch) {
				const originals = {
					abort: proto.abort,
					abortRetry: typeof proto.abortRetry === "function" ? proto.abortRetry : null,
				};
				const registries = new Set();

				const wrapMethod = (methodName, originalFn) =>
					function (...args) {
						const manager = this?.sessionManager;
						if (manager) {
							for (const map of registries) {
								const onUserAbort = map.get(manager);
								if (!onUserAbort) continue;
								try {
									onUserAbort("Aborted by user (Esc).");
								} catch (error) {
									record("user-abort", error, { methodName });
								}
								clearSessionQueues(this, this.agent);
							}
						}
						return originalFn.apply(this, args);
					};

				patch = { originals, registries };
				Object.defineProperty(proto, SESSION_ABORT_PATCH, { value: patch, configurable: true });
				proto.abort = wrapMethod("abort", originals.abort);
				if (originals.abortRetry) proto.abortRetry = wrapMethod("abortRetry", originals.abortRetry);
			}

			patch.registries.add(handlersByManager);
			patchRegistration = { proto, patch };
		} catch (error) {
			if (error?.code !== "ERR_MODULE_NOT_FOUND" && !String(error?.message ?? "").includes("Cannot find package")) {
				record("user-abort", error, { phase: "install" });
			}
		}
	}

	const ready = ensurePrototypePatch();

	return {
		ready,
		attach(ctx, onUserAbort) {
			if (disposed || typeof onUserAbort !== "function") return;
			if (ctx?.sessionManager && typeof ctx.sessionManager === "object") {
				handlersByManager.set(ctx.sessionManager, onUserAbort);
			}
			installUserAbortCapture(ctx, onUserAbort);
		},
		dispose() {
			disposed = true;
			handlersByManager.clear();
			if (patchRegistration) {
				const { proto, patch } = patchRegistration;
				patch.registries.delete(handlersByManager);
				if (patch.registries.size === 0) {
					proto.abort = patch.originals.abort;
					if (patch.originals.abortRetry) proto.abortRetry = patch.originals.abortRetry;
					if (proto[SESSION_ABORT_PATCH] === patch) delete proto[SESSION_ABORT_PATCH];
				}
				patchRegistration = null;
			}
		},
	};
}
