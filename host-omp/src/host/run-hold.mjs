// Silent run-hold manager for headless / print / `/goal` execution (CSP D9).
//
// Keeps one silent hold active whenever `BoardStation.shouldHoldRun()` is true,
// preventing print/goal runners from exiting in the quiet gap between Steward's
// turn ending and background Kanban cards emitting their terminal triage.

import { record } from "./diagnostics.mjs";

export function createRunHold({ getRootContext }) {
	let held = false;
	let releaseJob = null;
	const waiters = new Set();

	function notifyRelease() {
		for (const resolve of [...waiters]) {
			waiters.delete(resolve);
			resolve();
		}
	}

	function acquire() {
		if (held) return;
		held = true;
		const ctx = getRootContext?.();
		const jobs = ctx?.session?.asyncJobManager ?? ctx?.asyncJobManager ?? null;
		if (!jobs || typeof jobs.register !== "function") return;
		let finishPromise;
		const promise = new Promise((resolve) => {
			finishPromise = resolve;
		});
		let jobId = null;
		let done = false;
		const release = () => {
			if (done) return;
			done = true;
			if (releaseJob === release) releaseJob = null;
			if (jobId !== null) {
				try {
					jobs.acknowledgeDeliveries?.([jobId]);
				} catch (error) {
					record("run-hold", error, { phase: "ack" });
				}
			}
			finishPromise();
		};
		try {
			const ownerId = ctx?.agent?.id;
			jobId = jobs.register(
				"herd3-kanban",
				"Kanban background cards active",
				async () => {
					await promise;
					return "";
				},
				ownerId ? { ownerId } : undefined,
			);
			releaseJob = release;
		} catch (error) {
			finishPromise();
			record("run-hold", error, { phase: "register" });
		}
	}

	function release() {
		if (!held) return;
		held = false;
		releaseJob?.();
		releaseJob = null;
		notifyRelease();
	}

	function sync(shouldHold) {
		if (shouldHold) acquire();
		else release();
	}

	/**
	 * Optional `session_stop` await helper for runtimes without asyncJobManager:
	 * waits until the board settles (or the stop signal aborts).
	 */
	function waitUntilReleased(signal) {
		if (!held) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				waiters.delete(done);
				if (signal && typeof signal.removeEventListener === "function") {
					signal.removeEventListener("abort", done);
				}
				resolve();
			};
			waiters.add(done);
			if (signal) {
				if (signal.aborted) {
					done();
					return;
				}
				signal.addEventListener("abort", done, { once: true });
			}
		});
	}

	return Object.freeze({
		sync,
		release,
		isHeld: () => held,
		waitUntilReleased,
	});
}
