// Bash serialization: process-wide singleton FIFO lock over shell tools (`bash`, `eval`).
//
// CSP D4 & D5 guarantees:
//   - Concurrency = 1 across the entire process: protects cargo/bun locks, test
//     ports, and host CPU without locking the whole LLM turn (lock duration is
//     only one command execution, not the agent session).
//   - Bounded lease timeout (default 120s, cap 300s): a hung command is aborted
//     and the lock is unconditionally released, preventing singleton starvation.
//   - AbortSignal dequeue: a cancelled caller leaves the FIFO queue at once.
//   - AsyncLocalStorage reentrancy: a nested call inside an already-held lease
//     runs immediately instead of self-deadlocking.

import { AsyncLocalStorage } from "node:async_hooks";

const BASH_TOOLS = new Set(["bash", "eval"]);

export const DEFAULT_LEASE_MS = 120_000;
export const MAX_LEASE_MS = 300_000;

export function isBashTool(name) {
	return BASH_TOOLS.has(name);
}

export function bashAbortedError(signal) {
	if (signal?.reason instanceof Error) return signal.reason;
	const error = new Error("Shell tool call aborted while waiting for bash singleton lock.");
	error.name = "AbortError";
	error.code = "BASH_LOCK_ABORTED";
	return error;
}

export function bashLeaseTimeoutError(leaseMs) {
	const error = new Error(`Shell tool call exceeded bounded bash lock lease (${leaseMs}ms).`);
	error.name = "TimeoutError";
	error.code = "BASH_LEASE_TIMEOUT";
	return error;
}

function resolveLeaseMs(args, options, defaultLeaseMs, maxLeaseMs) {
	const cap = Number.isFinite(maxLeaseMs) && maxLeaseMs > 0 ? Math.trunc(maxLeaseMs) : MAX_LEASE_MS;
	const fallback = Math.min(
		Number.isFinite(defaultLeaseMs) && defaultLeaseMs > 0 ? Math.trunc(defaultLeaseMs) : DEFAULT_LEASE_MS,
		cap,
	);
	const explicitMs = options?.leaseMs;
	if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs > 0) {
		return Math.min(Math.trunc(explicitMs), cap);
	}
	const argTimeoutSec = args?.timeout;
	if (typeof argTimeoutSec === "number" && Number.isFinite(argTimeoutSec) && argTimeoutSec > 0) {
		return Math.min(Math.trunc(argTimeoutSec * 1000), cap);
	}
	return fallback;
}

/**
 * Create one isolated singleton FIFO bash queue.
 */
export function createBashQueue({
	defaultLeaseMs = DEFAULT_LEASE_MS,
	maxLeaseMs = MAX_LEASE_MS,
} = {}) {
	const HELD = new AsyncLocalStorage();
	const queue = [];
	let active = null;

	function launch(entry) {
		if (entry.detach) entry.detach();
		active = entry;

		const leaseController = new AbortController();
		let timedOut = false;
		let externalAbortHandler = null;

		const cleanupSignals = () => {
			if (externalAbortHandler && entry.signal && typeof entry.signal.removeEventListener === "function") {
				entry.signal.removeEventListener("abort", externalAbortHandler);
				externalAbortHandler = null;
			}
		};

		if (entry.signal) {
			if (entry.signal.aborted) {
				leaseController.abort(bashAbortedError(entry.signal));
			} else if (typeof entry.signal.addEventListener === "function") {
				externalAbortHandler = () => leaseController.abort(bashAbortedError(entry.signal));
				entry.signal.addEventListener("abort", externalAbortHandler, { once: true });
			}
		}

		let settled = false;
		let leaseTimer = null;

		const finish = (ok, value) => {
			if (settled) return;
			settled = true;
			if (leaseTimer !== null) {
				clearTimeout(leaseTimer);
				leaseTimer = null;
			}
			cleanupSignals();
			if (active === entry) active = null;
			if (ok) entry.resolve(value);
			else entry.reject(value);
			drain();
		};

		leaseTimer = setTimeout(() => {
			timedOut = true;
			const timeoutErr = bashLeaseTimeoutError(entry.leaseMs);
			try {
				leaseController.abort(timeoutErr);
			} catch {
				// Ignore abort listener errors.
			}
			finish(false, timeoutErr);
		}, entry.leaseMs);
		leaseTimer.unref?.();

		let runPromise;
		try {
			runPromise = Promise.resolve(HELD.run(entry, () => entry.run(leaseController.signal)));
		} catch (error) {
			runPromise = Promise.reject(error);
		}
		runPromise.then(
			(value) => {
				if (!timedOut) finish(true, value);
			},
			(error) => {
				if (!timedOut) finish(false, error);
			},
		);
	}

	function drain() {
		if (active !== null) return;
		while (queue.length > 0) {
			const next = queue.shift();
			if (next.signal?.aborted) {
				if (next.detach) next.detach();
				next.reject(bashAbortedError(next.signal));
				continue;
			}
			launch(next);
			return;
		}
	}

	/**
	 * Run one shell command behind the singleton FIFO lock with a bounded lease.
	 *
	 * @param {string} name Tool name (`bash` or `eval`).
	 * @param {Record<string, unknown>} args Tool arguments.
	 * @param {(boundedSignal: AbortSignal) => Promise<unknown> | unknown} run Underlying execution.
	 * @param {AbortSignal} [signal] Optional caller abort signal.
	 * @param {{ leaseMs?: number }} [options] Optional lease override (still clamped to maxLeaseMs).
	 */
	function serializeBash(name, args, run, signal, options = {}) {
		if (signal?.aborted) return Promise.reject(bashAbortedError(signal));
		if (HELD.getStore()) {
			try {
				return Promise.resolve(run(signal));
			} catch (error) {
				return Promise.reject(error);
			}
		}
		const leaseMs = resolveLeaseMs(args, options, defaultLeaseMs, maxLeaseMs);
		return new Promise((resolve, reject) => {
			const entry = {
				name,
				leaseMs,
				signal: signal ?? null,
				run,
				resolve,
				reject,
				detach: null,
			};
			if (signal && typeof signal.addEventListener === "function") {
				const onAbort = () => {
					const idx = queue.indexOf(entry);
					if (idx === -1) return;
					queue.splice(idx, 1);
					entry.detach?.();
					reject(bashAbortedError(signal));
					drain();
				};
				signal.addEventListener("abort", onAbort, { once: true });
				entry.detach = () => signal.removeEventListener("abort", onAbort);
			}
			queue.push(entry);
			drain();
		});
	}

	function stats() {
		return {
			busy: active !== null,
			queued: queue.length,
		};
	}

	return { serializeBash, stats };
}

const defaultQueue = createBashQueue();

export const serializeBash = defaultQueue.serializeBash;
