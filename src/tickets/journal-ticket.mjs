// Single official `.jsonl` journal append attempt; scheduling lives in TodoStation.

export function createJournalTicket({ host, getStation }) {
	async function persist({ revision, entry }) {
		let error;
		let ok = true;
		try {
			await host.journal.appendEntry(entry);
		} catch (caught) {
			ok = false;
			error = caught;
		}
		getStation().reconcileJournal({ revision, ok, error });
		if (!ok) host.report.record("journal-persist", error, { revision });
	}

	return function persistJournal(spec) {
		void persist(spec).catch((error) => host.report.record("journal-persist-fatal", error));
	};
}
