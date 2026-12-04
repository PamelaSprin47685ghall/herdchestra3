// Teardown ticket for one UI runtime.
//
// Order is part of the contract: mark disposed first so a boot still in flight
// cannot install anything; wait (bounded) for that boot to settle so its writes
// land before the final flush; flush deltas while the caller's runtime still
// resolves dispatch; then clear the owner and release listeners, watchers, and
// the server. Every step is best-effort and diagnosed.

import { record } from "../host/diagnostics.mjs";

/**
 * Run `boot` to settlement, but never longer than `deadlineMs`.
 */
export function settleBoot(boot, deadlineMs) {
	if (!boot) return Promise.resolve();
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(finish, deadlineMs);
		timer.unref?.();
		function finish() {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve();
		}
		Promise.resolve(boot).then(finish, finish);
	});
}

// A station's dispatch must resolve through the runtimeRef it was born with.
// Reading a shared runtime reference at flush time would deliver one
// session's pending deltas to whichever session was installed most recently.
export function bindStationDispatch(runtimeRef) {
	return (event) => runtimeRef?.capabilitiesDispatch?.(event);
}

function disposeQuietly(domain, dispose) {
	try {
		dispose();
	} catch (error) {
		record(domain, error);
	}
}

export async function shutdownRuntime(current, { deadlineMs = 2000, onClear = null } = {}) {
	if (!current) return;
	current.disposed = true;
	await settleBoot(current.bootPromise, deadlineMs);
	current.station?.flushDeltas?.();
	onClear?.(current);
	disposeQuietly("unsubscribe-usage", () => current.unsubscribeUsage?.());
	disposeQuietly("unsubscribe-capture", () => current.unsubscribeCapture?.());
	disposeQuietly("capture-hub-dispose", () => current.captureHub?.dispose?.());
	disposeQuietly("editor-binding-dispose", () => current.editorBinding?.dispose?.());
	disposeQuietly("bridge-cancel", () => current.bridge?.cancel?.());
	disposeQuietly("watcher-dispose", () => current.watcher?.dispose?.());
	disposeQuietly("kanban-observer-dispose", () => current.kanbanObserver?.dispose?.());
	disposeQuietly("ui-decoration-dispose", () => current.uiDecoration?.dispose?.());
	try {
		await current.server?.close?.();
	} catch (error) {
		record("server-close", error);
	}
}
