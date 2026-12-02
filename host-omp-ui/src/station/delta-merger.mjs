import { mergeDelta } from "./domain/delta-merger.mjs";

// Own the scheduled flush outside the pure batching rules. Scheduling and
// cancellation are host capabilities; an unwired station flushes immediately.
export function createDeltaMerger(dispatch, schedule, cancelTimer) {
	let pending = null;
	let timer = null;
	let scheduled = false;
	function cancel() {
		const handle = scheduled ? timer : null;
		timer = null;
		scheduled = false;
		if (handle != null) cancelTimer?.(handle);
	}
	function flush() {
		cancel();
		const frame = pending;
		pending = null;
		if (frame) dispatch(frame);
	}
	function push(frame, flushNow = false) {
		const previous = pending;
		const plan = mergeDelta(previous, frame);
		pending = plan.pending;
		if (previous && plan.emitted.length) cancel();
		if (pending && (flushNow || !schedule)) {
			cancel();
			plan.emitted.push(pending);
			pending = null;
		} else if (pending && !scheduled) {
			scheduled = true;
			timer = schedule(flush);
		}
		for (const emitted of plan.emitted) dispatch(emitted);
	}
	return { push, flush };
}
