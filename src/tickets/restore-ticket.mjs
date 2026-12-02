import { renderSkill } from "../station/domain/kanban-document.mjs";

export function createRestoreTicket({ host, station }) {
	return async function restoreFromDisk() {
		try {
			const raw = await host.storage.loadBoard();
			const result = station.reconcileRestore(raw);
			if (!result.ok) host.report.record("restore", new Error(result.message), { code: result.code });
			if (result.restored) {
				const { cards, triage } = station.snapshot();
				await Promise.all([...cards, ...triage].map((item) => host.storage.prepareSkill(item.id, renderSkill(item))));
			}
			return result;
		} catch (error) {
			host.report.record("restore", error);
			return { ok: false, code: "RESTORE_ERROR", message: error instanceof Error ? error.message : String(error) };
		}
	};
}
