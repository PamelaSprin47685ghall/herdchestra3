// Worker execution ticket: the ONLY place `host.task.run` is awaited.
//
// Detached coroutine with an unconditional catch-all boundary. Reconciles raw
// results back synchronously via `station.reconcileWorkerStage`.

export function createWorkerTicket({ host, getStation }) {
	async function executeWorker(spec) {
		let rawResult;
		try {
			rawResult = await host.task.run({
				...spec,
				isActive: () => getStation().isStageActive(spec.workerId, spec.epoch),
				onContextManifest(manifest) {
					getStation().reconcileContextManifest(spec.workerId, spec.epoch, manifest);
				},
				onSessionRef(ref) {
					getStation().reconcileWorkerSessionRef(spec.workerId, spec.epoch, ref);
				},
				onLog(entry) {
					getStation().recordWorkerLog(spec.workerId, entry);
				},
			});
		} catch (error) {
			host.report.record("worker-ticket", error, {
				workerId: spec.workerId,
				epoch: spec.epoch,
			});
			rawResult = {
				ok: false,
				aborted: spec.signal?.aborted === true,
				text: "",
				error: error instanceof Error ? error.message : String(error),
			};
		}
		try {
			getStation().reconcileWorkerStage(
				spec.workerId,
				spec.epoch,
				rawResult ?? { ok: false, error: "Task runner returned empty result." },
			);
		} catch (error) {
			host.report.record("reconcile-worker", error, {
				workerId: spec.workerId,
				epoch: spec.epoch,
			});
		}
	}

	return function runWorker(spec) {
		void executeWorker(spec).catch((error) => {
			host.report.record("worker-ticket-fatal", error, { workerId: spec?.workerId });
		});
	};
}
