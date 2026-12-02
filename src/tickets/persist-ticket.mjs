// A single persistence attempt; scheduling belongs to BoardStation.
import { renderSkill } from "../station/domain/kanban-document.mjs";
export function createPersistTicket({ host, getStation }) {
	async function persist({ revision, serialized }) {
		let error;
		let ok = true;
		try {
			await host.storage.saveBoard(serialized, { revision, renderSkill });
		} catch (caught) {
			ok = false;
			error = caught;
		}
		getStation().reconcilePersist({ revision, ok, error });
		if (!ok) host.report.record("persist", error, { revision });
	}
	return function persistBoard(spec) {
		void persist(spec).catch((error) => host.report.record("persist-fatal", error));
	};
}
