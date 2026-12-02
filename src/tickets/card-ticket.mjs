// Stage ticket: the ONLY place `host.task.run` is awaited.
//
// Fire-and-forget coroutine with an unconditional catch-all boundary. Never
// writes station fields directly; reconciles raw results back via
// `station.reconcileStage(cardId, epoch, stage, rawResult)`.

export function createCardTicket({ host, getStation }) {
	async function executeStage(spec) {
		let rawResult;
		try {
			const { document, buildPrompt, captureChanges, chronicleSource, ...task } = spec;
			const preparation = host.storage.prepareSkill(spec.cardId, document, false);
			if (preparation != null) await preparation;
			const shared = host.storage.readSharedFiles(spec.cardId);
			const files = shared == null ? undefined : await shared;
			const chronicle = chronicleSource ? await host.storage.readDevOpsChronicle(chronicleSource.sessionFile, chronicleSource.cursor) : undefined;
			spec.signal?.throwIfAborted();
			const changes = captureChanges ? getStation().captureStageFileChanges(spec.cardId, spec.epoch) : null;
			rawResult = await host.task.run({
				...task,
				...buildPrompt(files, document, changes, chronicle),
				isActive: () => getStation().isStageActive(spec.cardId, spec.epoch, spec.stage),
				onContextManifest(manifest, cursor, ref) {
					getStation().reconcileContextManifest(spec.cardId, spec.epoch, spec.stage, manifest, cursor, ref);
				},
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
		if (rawResult && !rawResult.terminalCommitted && !spec.signal?.aborted) {
			try {
				const delivery = host.storage.readDeliverable(spec.cardId, spec.role);
				if (delivery != null) rawResult = { ...rawResult, deliverable: await delivery };
			} catch (error) { host.report.record("read-deliverable", error, { cardId: spec.cardId }); }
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
