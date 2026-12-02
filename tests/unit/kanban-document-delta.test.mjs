import { describe, expect, test } from "bun:test";
import { BoardStation } from "../../src/station/board-station.mjs";
import { createVerdictTicket } from "../../src/tickets/skill-ticket.mjs";
import { createToolCatalog } from "../../src/tools/catalog.mjs";
import { buildStewardSystemPrompt } from "../../src/station/domain/prompts.mjs";

function setup(onDelta = null) {
	const launches = [];
	const tickets = { runStage: (spec) => launches.push(spec), wakeSteward() {}, persistBoard() {}, syncRunHold() {}, publishBoard() {} };
	return { station: new BoardStation({ tickets, onDelta, ownerId: "mine" }), launches };
}
function create(station) {
	station.onUserPrompt();
	return station.executeTriageApply({ emit: [{ title: "Searchable title", mission: "Secret mission", guards: ["finish"], checks: ["verify"] }] }).emitted[0].id;
}
describe("collective memory", () => {
	test("file deltas reach the assigned agent and subscribers without changing lifecycle fields", () => {
		const delivered = [];
		const { station, launches } = setup((batch) => delivered.push(...batch));
		const id = create(station);
		station.subscribe("reader", id);
		station.subscribe("unrelated", "T-001");
		delivered.length = 0;
		const file = `kanban://${id}/notes.md`;
		station.recordKanbanFileChange({ entity: id, file, before: "Original", after: "Revised" });
		for (const subscriber of [launches[0].id, "reader"]) {
			const event = delivered.find((d) => d.subscriberId === subscriber)?.deltas.find((event) => event.changes.file);
			expect(event?.changes.file.path).toBe(file);
			expect(event?.changes.file.diff).toContain("+Revised");
		}
		expect(delivered.some((d) => d.subscriberId === "unrelated")).toBe(false);
		expect(station.drainDeltas("reader")).toEqual([]);
		expect(station.cardView(id).card).toMatchObject({ epoch: launches[0].epoch, mission: "Secret mission", column: "in-progress" });
		expect(station.reconcileDevOpsGoal(id, launches[0].epoch, "complete", { text: "Ready" }).ok).toBe(true);
		expect(station.reconcileDevOpsGoal(id, launches[0].epoch, "complete", { text: "Duplicate" }).code).toBe("CARD_STALE");
	});
	test("legacy restore and foreign ownership", () => {
		const { station } = setup();
		const id = create(station);
		const saved = JSON.parse(station.serializedBoard());
		delete saved.cards[0].ownerId;
		const local = setup().station;
		expect(local.restore(saved).ok).toBe(true);
		saved.cards[0].ownerId = "other";
		const foreign = setup();
		expect(foreign.station.restore(saved).ok).toBe(true);
		expect(foreign.launches).toHaveLength(0);
		expect(foreign.station.executeCancel({ id }).code).toBe("READ_ONLY");
	});
	test("tool outputs report transitions without supplied content", async () => {
		const { station, launches } = setup();
		let identity = { role: "steward" };
		const host = { session: { roleOf: () => identity }, storage: { readDeliverable: () => ({ text: "private QA evidence" }) } };
		const tools = createToolCatalog({ station, host, submitVerdict: createVerdictTicket({ host, station }) });
		const call = (name, args) => tools.find((tool) => tool.name === name).execute("call", args, null, null, {});
		station.onUserPrompt();
		const applied = call("kanban_triage_apply", { emit: [{ title: "private title", mission: "private mission", guards: ["g"], checks: ["c"] }] });
		expect(applied.content[0].text).not.toContain("private");
		const spec = launches[0];
		identity = { role: "devops", cardId: spec.cardId, epoch: spec.epoch };
		const proposed = call("kanban_propose", { items: [{ title: "private title", body: "private body" }] });
		expect(proposed.content[0].text).toStartWith("side:");
		station.reconcileDevOpsGoal(spec.cardId, spec.epoch, "complete", { text: "private delivery" });
		station.reconcileStage(spec.cardId, spec.epoch, spec.stage, { ok: true });
		const qa = launches[1];
		identity = { role: "qa", cardId: qa.cardId, epoch: qa.epoch };
		const verdict = await call("kanban_verdict", { decision: "APPROVE" });
		expect(verdict.content[0].text).not.toContain("private");
		identity = { role: "steward" };
		const another = create(station);
		const cancelled = call("kanban_cancel", { id: another, reason: "private reason" });
		expect(cancelled.content[0].text).not.toContain("private");
	});
	test("memory prompt", () => { expect(buildStewardSystemPrompt()).toContain("collective memory"); });
});
