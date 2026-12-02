import { describe, expect, test } from "bun:test";
import { BoardStation } from "../../src/station/board-station.mjs";
import { parseKanbanUri } from "../../src/station/domain/kanban-document.mjs";
import { createToolCatalog } from "../../src/tools/catalog.mjs";
import { buildStewardSystemPrompt } from "../../src/station/domain/prompts.mjs";

function setup(onDelta = null) {
	const launches = [];
	const tickets = { runStage: (spec) => launches.push(spec), wakeSteward() {}, persistBoard() {}, syncRunHold() {}, publishBoard() {} };
	return { station: new BoardStation({ tickets, onDelta, ownerId: "mine" }), launches };
}
function create(station) {
	const t = station.onUserPrompt("request").triageItem.id;
	return station.executeTriageApply({ consume: [t], emit: [{ title: "Searchable title", mission: "Secret mission", guards: ["finish"], checks: ["verify"] }] }).emitted[0].id;
}
describe("collective memory", () => {
	test("documents, revisions, roles and lifecycle protection", () => {
		const { station } = setup();
		const t = station.onUserPrompt("body").triageItem.id;
		expect(station.readKanban(`kanban://${t}`).content).toContain("body");
		const id = station.executeTriageApply({ consume: [t], emit: [{ title: "Title", mission: "Mission text", guards: ["guard"], checks: ["check"] }] }).emitted[0].id;
		const uri = `kanban://${id}`;
		expect(station.readKanban("kanban://").content).toBe(station.readKanban("kanban://index").content);
		expect(station.readKanban("kanban://").content).not.toContain("Mission text");
		expect(station.readKanban(`${uri}#mission`).content).toBe("Mission text");
		const doc = station.readKanban(uri);
		expect(station.editKanban(uri, { role: "devops", oldText: "Mission text", newText: "new" }).code).toBe("ROLE_FORBIDDEN");
		expect(station.editKanban(uri, { role: "steward", baseRevision: 0, oldText: "Mission text", newText: "new" }).code).toBe("REVISION_CONFLICT");
		expect(station.editKanban(uri, { role: "steward", oldText: "missing", newText: "new" }).ok).toBe(false);
		expect(station.editKanban(uri, { role: "steward", baseRevision: doc.revision, oldText: "Mission text", newText: "new" }).ok).toBe(true);
		const next = station.readKanban(uri);
		expect(station.writeKanban(uri, next.content.replace("@epoch", "@changed"), { role: "steward" }).code).toBe("READ_ONLY");
		expect(station.writeKanban(uri, next.content.replace("new", "newer"), { role: "steward" }).ok).toBe(true);
		expect(station.writeKanban("kanban://index", "x", { role: "steward" }).ok).toBe(false);
		for (const bad of ["kanban://../x", "kanban://K-001?x", "kanban://K-001#bad"]) expect(parseKanbanUri(bad).ok).toBe(false);
		expect(station.readKanban("kanban://K-999").ok).toBe(false);
	});
	test("subscriber filtering and synchronous delivery", () => {
		const delivered = [];
		const { station, launches } = setup((batch) => delivered.push(...batch));
		const id = create(station);
		station.readKanban(`kanban://${id}`, { subscriberId: "reader" });
		delivered.length = 0;
		station.editKanban(`kanban://${id}`, { role: "steward", oldText: "Secret mission", newText: "Revised" });
		expect(delivered.some((d) => d.subscriberId === launches[0].id)).toBe(true);
		expect(delivered.some((d) => d.subscriberId === "reader")).toBe(true);
		expect(delivered.some((d) => d.subscriberId === "unrelated")).toBe(false);
		expect(station.drainDeltas("reader")).toEqual([]);
		station.unsubscribe("reader");
		delivered.length = 0;
		station.editKanban(`kanban://${id}`, { role: "steward", oldText: "Revised", newText: "Again" });
		expect(delivered.some((d) => d.subscriberId === "reader")).toBe(false);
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
		expect(foreign.station.editKanban(`kanban://${id}`, { role: "steward", oldText: "Secret mission", newText: "x" }).code).toBe("READ_ONLY");
	});
	test("tool outputs report transitions without supplied content", () => {
		const { station, launches } = setup();
		let identity = { role: "steward" };
		const tools = createToolCatalog({ station, host: { session: { roleOf: () => identity } } });
		const call = (name, args) => tools.find((tool) => tool.name === name).execute("call", args, null, null, {});
		const triage = station.onUserPrompt("request").triageItem.id;
		const applied = call("kanban_triage_apply", { consume: [triage], emit: [{ title: "private title", mission: "private mission", guards: ["g"], checks: ["c"] }] });
		expect(applied.content[0].text).not.toContain("private");
		const spec = launches[0];
		identity = { role: "devops", cardId: spec.cardId, epoch: spec.epoch };
		const proposed = call("kanban_propose", { items: [{ title: "private title", body: "private body" }] });
		expect(proposed.content[0].text).toStartWith("side:");
		const finished = call("kanban_finish", { status: "done", report: "private report" });
		expect(finished.content[0].text).not.toContain("private");
		station.reconcileStage(spec.cardId, spec.epoch, spec.stage, { ok: true });
		const qa = launches[1];
		identity = { role: "qa", cardId: qa.cardId, epoch: qa.epoch };
		const verdict = call("kanban_verdict", { decision: "APPROVE", report: "private report" });
		expect(verdict.content[0].text).not.toContain("private");
		identity = { role: "steward" };
		const another = create(station);
		const cancelled = call("kanban_cancel", { id: another, reason: "private reason" });
		expect(cancelled.content[0].text).not.toContain("private");
	});
	test("memory prompt", () => { expect(buildStewardSystemPrompt()).toContain("collective memory"); });
});
