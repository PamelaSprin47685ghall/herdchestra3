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
	station.onUserPrompt();
	return station.executeTriageApply({ emit: [{ title: "Searchable title", mission: "Secret mission", guards: ["finish"], checks: ["verify"] }] }).emitted[0].id;
}
describe("collective memory", () => {
	test("documents, revisions, roles and lifecycle protection", () => {
		const { station, launches } = setup();
		station.onUserPrompt();
		const id = station.executeTriageApply({ emit: [{ title: "Title", mission: "Mission text", guards: ["guard"], checks: ["check"] }] }).emitted[0].id;
		const t = station.executePropose(id, launches[0].epoch, { items: [{ title: "Side", body: "body" }] }).triageIds[0];
		expect(station.readKanban(`kanban://${t}`).content).toContain("body");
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
	for (const status of ["yield", "done"]) {
		test(`stale DevOps ${status} keeps the worker running across contract edits`, () => {
			const { station, launches } = setup();
			const id = create(station);
			const uri = `kanban://${id}`;
			const { epoch } = launches[0];
			const tools = createToolCatalog({ station, host: { session: { roleOf: () => ({ role: "devops", cardId: id, epoch }) } } });
			const finish = tools.find((tool) => tool.name === "kanban_finish");
			const call = (args) => finish.execute("call", args, null, null, {});
			const original = station.readKanban(uri);
			expect(station.editKanban(`${uri}#mission`, { role: "steward", oldText: "Secret mission", newText: "Clarified mission" }).ok).toBe(true);
			const firstEdit = station.readKanban(uri);
			expect(station.writeKanban(uri, firstEdit.content.replace("- verify", "- verify boundary"), { role: "steward" }).ok).toBe(true);
			const current = station.readKanban(uri);
			const snapshot = station.snapshot();

			for (const baseRevision of [undefined, original.revision, firstEdit.revision, current.revision + 1]) {
				const result = call({ status, report: "Based on earlier instructions", baseRevision });
				expect(result.isError).toBe(true);
				expect(result.details.code).toBe("CONTRACT_CHANGED");
				expect(result.details.stopLoop).toBeUndefined();
				expect(result.content[0].text).toContain(uri);
				expect(station.snapshot()).toEqual(snapshot);
			}

			// Unrelated board activity after the worker's read still permits its decision.
			expect(station.executePropose(id, epoch, { items: [{ title: "Observation", body: "Other activity" }] }).ok).toBe(true);
			expect(call({ status, report: "Reassessed the clarified mission and check", baseRevision: current.revision }).details.stopLoop).toBe(true);
			expect(station.cardView(id).card.column).toBe(status === "done" ? "in-review" : "yielded");
			expect(call({ status, report: "Duplicate", baseRevision: current.revision }).details.code).toBe("CARD_STALE");
			expect(launches).toHaveLength(1);
		});
	}
	test("QA reviews the current contract and a fresh stage inherits earlier edits", () => {
		const { station, launches } = setup();
		const id = create(station);
		const uri = `kanban://${id}`;
		const dev = launches[0];
		expect(station.writeKanban(uri, station.readKanban(uri).content, { role: "steward" }).ok).toBe(true);
		expect(station.executeFinish(id, dev.epoch, { status: "done", report: "Ready" }).ok).toBe(true);
		station.reconcileStage(id, dev.epoch, dev.stage, { ok: true });
		const qa = launches[1];
		const verdict = { decision: "REVISE", report: "Exercise the revised check" };
		const edit = station.editKanban(`${uri}#checks`, { role: "steward", oldText: "verify", newText: "verify boundary" });
		expect(edit.ok).toBe(true);
		expect(station.executeVerdict(id, qa.epoch, verdict).code).toBe("CONTRACT_CHANGED");
		expect(station.cardView(id).card.column).toBe("in-review");
		expect(station.executeVerdict(id, qa.epoch, { ...verdict, baseRevision: station.readKanban(uri).revision }).ok).toBe(true);
		station.reconcileStage(id, qa.epoch, qa.stage, { ok: true });
		const next = launches[2];
		expect(next.prompt).toContain("verify boundary");
		expect(station.executeFinish(id, next.epoch, { status: "yield", report: "Still blocked" }).ok).toBe(true);
	});
	test("editing one card does not fence a different worker", () => {
		const { station, launches } = setup();
		const id = create(station);
		const other = create(station);
		const uri = `kanban://${id}`;
		expect(station.editKanban(uri, { role: "steward", oldText: "Secret mission", newText: "Clarified" }).ok).toBe(true);
		const terminal = { status: "yield", report: "Still blocked" };
		expect(station.executeFinish(other, launches[1].epoch, terminal).ok).toBe(true);
		// The card read now carries a board revision newer than its last edit.
		expect(station.executeFinish(id, launches[0].epoch, { ...terminal, baseRevision: station.readKanban(uri).revision }).ok).toBe(true);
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
		station.onUserPrompt();
		const applied = call("kanban_triage_apply", { emit: [{ title: "private title", mission: "private mission", guards: ["g"], checks: ["c"] }] });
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
