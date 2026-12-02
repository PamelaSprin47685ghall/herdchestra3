// Stage ticket: the ONLY place `host.task.run` is awaited.
//
// Fire-and-forget coroutine with an unconditional catch-all boundary. Never
// writes station fields directly; reconciles raw results back via
// `station.reconcileStage(cardId, epoch, stage, rawResult)`.

export function createCardTicket({ host, getStation }) {
	async function executeStage(spec) {
		let rawResult;
		try {
			rawResult = await host.task.run({
				...spec,
				onSessionRef(ref) {
					getStation().reconcileDevOpsSessionRef(spec.cardId, spec.epoch, ref);
				},
				onLog(entry) {
					Promise.resolve()
						.then(() => host.storage.appendCardLog(spec.cardId, entry))
						.catch((error) => host.report.record("card-log", error, { cardId: spec.cardId }));
				},
			});
		} catch (error) {
			host.report.record("card-ticket", error, {
				cardId: spec.cardId,
				stage: spec.stage,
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
			getStation().reconcileStage(
				spec.cardId,
				spec.epoch,
				spec.stage,
				rawResult ?? { ok: false, error: "Task runner returned empty result." },
			);
		} catch (error) {
			host.report.record("reconcile-stage", error, {
				cardId: spec.cardId,
				stage: spec.stage,
				epoch: spec.epoch,
			});
		}
	}

	return function runStage(spec) {
		void executeStage(spec).catch((error) => {
			host.report.record("card-ticket-fatal", error, { cardId: spec?.cardId });
		});
	};
}
