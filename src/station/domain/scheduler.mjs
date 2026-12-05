// Pure FIFO concurrency slot scheduler for `queued` Workers (`W-xxx`).

import { cloneWorker, isSelfWorker } from "./primitives.mjs";

function fifoCompare(left, right) {
	if (left.updatedAt !== right.updatedAt) return left.updatedAt - right.updatedAt;
	if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function selectWorkerDispatches(state, runningWorkerIds, ownerId = null) {
	if (state.enginePaused || state.globalPause) return [];
	const available = Math.max(0, state.limits.maxConcurrent - runningWorkerIds.size);
	if (available === 0) return [];

	const ready = [];
	for (const worker of state.workers) {
		if (isSelfWorker(worker)) continue;
		if (worker.ownerId && worker.ownerId !== ownerId) continue;
		if (runningWorkerIds.has(worker.id)) continue;
		if (worker.status === "queued") ready.push(worker);
	}
	ready.sort(fifoCompare);
	return ready.slice(0, available).map((w) => ({ workerId: w.id }));
}

export function commitWorkerDispatches(state, dispatches, now) {
	if (!Array.isArray(dispatches) || dispatches.length === 0) {
		return { nextState: state, launches: [] };
	}
	const chosenIds = new Set(dispatches.map((d) => d.workerId));
	const launches = [];
	const nextWorkers = state.workers.map((worker) => {
		if (!chosenIds.has(worker.id)) return worker;
		const nextEpoch = worker.epoch + 1;
		const pendingResume = worker.pendingResume ?? null;
		const nextWorker = {
			...worker,
			status: "running",
			epoch: nextEpoch,
			startedAt: worker.startedAt ?? now,
			updatedAt: now,
		};
		delete nextWorker.pendingResume;
		launches.push({
			worker: cloneWorker(nextWorker),
			epoch: nextEpoch,
			pendingResume,
		});
		return nextWorker;
	});

	const order = new Map(dispatches.map((d, i) => [d.workerId, i]));
	launches.sort((a, b) => (order.get(a.worker.id) ?? 0) - (order.get(b.worker.id) ?? 0));

	return {
		nextState: {
			...state,
			revision: state.revision + 1,
			workers: nextWorkers,
		},
		launches,
	};
}
