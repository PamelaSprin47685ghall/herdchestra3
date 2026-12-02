import { renderSkill } from "../station/domain/kanban-document.mjs";

export function createVerdictTicket({ host, station }) {
	return async function submitVerdict(cardId, epoch, decision) {
		const deliverable = await host.storage.readDeliverable(cardId, "qa");
		return station.executeVerdict(cardId, epoch, decision, deliverable);
	};
}

export function createSkillTicket({ host, station }) {
	return async function prepareSkills(ids) {
		await Promise.all(ids.map(async (id) => {
			const entry = station.cardView(id);
			if (!entry.ok) return;
			try { await host.storage.prepareSkill(id, renderSkill(entry.card ?? entry.triage), false); }
			catch (error) { host.report.record("materialize-skill", error, { id }); }
		}));
	};
}
