export function createRestoreTicket({ host, station }) {
	return async function restoreFromDisk() {
		try {
			const raw = await host.storage.loadBoard();
			const result = station.reconcileRestore(raw);
			if (!result.ok) host.report.record("restore", new Error(result.message), { code: result.code });
			return result;
		} catch (error) {
			host.report.record("restore", error);
			return { ok: false, code: "RESTORE_ERROR", message: error instanceof Error ? error.message : String(error) };
		}
	};
}
