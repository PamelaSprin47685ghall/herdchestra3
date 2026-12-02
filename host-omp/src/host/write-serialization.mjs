/**
 * Process-wide FIFO write barrier. Footprint and arbitration policy live in
 * domain/write-footprint.mjs; this resource owns only queue + nested ownership.
 *
 * One FIFO queue preserves conflict fairness, while disjoint footprints launch
 * together. AsyncLocalStorage gives nested writes their outer ownership chain.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { abortedError, covers, footprintsConflict, targetKeys } from "./write-footprint.mjs";

export { abortedError, EXCLUSIVE, extractInputPaths, isWriteTool, normalizeTargetPath, targetKeys } from "./write-footprint.mjs";

export function createWriteQueue() {
	const HELD = new AsyncLocalStorage();
	const NO_ANCESTORS = new Set();
	const queue = [];
	const activeEntries = new Set();

	function launch(entry) {
		if (entry.detach) entry.detach();
		activeEntries.add(entry);
		let result;
		try {
			result = Promise.resolve(HELD.run(entry, entry.run));
		} catch (error) {
			result = Promise.reject(error);
		}
		const release = () => {
			activeEntries.delete(entry);
			drain();
		};
		result.then(entry.resolve, entry.reject).then(release, release);
	}

	/** Launch the longest conflict-free prefix, skipping only own ancestors. */
	function drain() {
		const blocked = [...activeEntries];
		let index = 0;
		while (index < queue.length) {
			const entry = queue[index];
			let conflicts = false;
			for (const other of blocked) {
				if (entry.ancestors.has(other)) continue;
				if (footprintsConflict(entry, other)) {
					conflicts = true;
					break;
				}
			}
			if (conflicts) {
				blocked.push(entry);
				index += 1;
				continue;
			}
			queue.splice(index, 1);
			launch(entry);
			blocked.push(entry);
		}
	}

	function serializeWrite(name, args, cwd, run, signal) {
		if (signal?.aborted) return Promise.reject(abortedError(signal));
		const footprint = targetKeys(name, args, cwd);
		const keySet = new Set(footprint.keys);
		const held = HELD.getStore();
		if (held && covers(held, { exclusive: footprint.exclusive, keys: footprint.keys, keySet })) {
			try {
				return Promise.resolve(run());
			} catch (error) {
				return Promise.reject(error);
			}
		}
		const ancestors = held ? new Set([...held.ancestors, held]) : NO_ANCESTORS;
		return new Promise((resolve, reject) => {
			const entry = { exclusive: footprint.exclusive, keys: footprint.keys, keySet, ancestors, run, resolve, reject, detach: null };
			if (signal && typeof signal.addEventListener === "function") {
				const onAbort = () => {
					const at = queue.indexOf(entry);
					if (at === -1) return;
					queue.splice(at, 1);
					entry.detach();
					reject(abortedError(signal));
					drain();
				};
				signal.addEventListener("abort", onAbort, { once: true });
				entry.detach = () => signal.removeEventListener("abort", onAbort);
			}
			queue.push(entry);
			drain();
		});
	}

	return { serializeWrite };
}

const defaultQueue = createWriteQueue();
export const serializeWrite = defaultQueue.serializeWrite;
