// Persist ticket: revision-coalesced atomic persistence for `.kanban/board.json`.
//
// Ensures at most one save is in flight at a time and always flushes the latest
// committed revision without blocking BoardStation. Catch-all swallows errors
// into `host.report.record`.

export function createPersistTicket({ host, getStation }) {
	let inFlight = false;
	let latestRequestedRev = -1;
	let lastPersistedRev = -1;

	async function drain() {
		if (inFlight) return;
		inFlight = true;
		try {
			while (latestRequestedRev > lastPersistedRev) {
				const station = getStation();
				const targetRev = latestRequestedRev;
				const rev = station.revision();
				const serialized = station.serializedBoard();
				try {
					await host.storage.saveBoard(serialized, { revision: rev });
					// Success-only, revision-fenced acknowledgement.
					lastPersistedRev = Math.max(lastPersistedRev, targetRev, rev);
				} catch (error) {
					host.report.record("persist", error, { revision: rev });
					// No-spin policy: stop draining; the unpersisted revision stays pending
					// and is retried on the next persist request.
					break;
				}
			}
		} finally {
			inFlight = false;
		}
	}

	return function persistBoard(revision) {
		const target = typeof revision === "number" ? revision : getStation().revision();
		if (target > latestRequestedRev) latestRequestedRev = target;
		void drain().catch((error) => {
			host.report.record("persist-fatal", error);
		});
	};
}
