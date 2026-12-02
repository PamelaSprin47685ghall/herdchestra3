import { expect, test } from "bun:test";
import { createEngine } from "../../src/index.mjs";
import { BoardStation } from "../../src/station/board-station.mjs";
import { buildStewardSystemPrompt } from "../../src/station/domain/prompts.mjs";
import { executeDocument } from "../../host-omp/src/host/kanban-protocol.mjs";

function harness(limits) {
	const launches = [];
	const station = new BoardStation({ limits, tickets: {
		runStage: (spec) => launches.push(spec), wakeSteward() {}, persistBoard() {}, publishBoard() {}, syncRunHold() {},
	} });
	return { station, launches };
}

const contract = { title: "Check the contract", mission: "Old mission", guards: ["Guard"], checks: ["Check"] };
const ref = { agentId: "K-001-devops", sessionFile: "/saved/K-001-devops.jsonl", compatibilityKey: "hash", model: "p/m", effort: "low" };

for (const released of [false, true]) {
	test(`editing a yielded mission requeues it once (old slot released: ${released})`, () => {
		const { station, launches } = harness();
		const id = start(station, false);
		const initial = launches[0];
		station.reconcileDevOpsSessionRef(id, initial.epoch, ref);
		const yielded = station.executeFinish(id, initial.epoch, { status: "yield", report: "Blocked on old mission" });
		if (released) station.reconcileStage(id, initial.epoch, "devops", { ok: true, sessionRef: ref });
		const uri = `kanban://${id}`;
		const doc = station.readKanban(uri);
		expect(station.writeKanban(uri, doc.content, { role: "steward" }).requeued).toBeFalsy();
		expect(station.cardView(id).card.column).toBe("yielded");
		const result = station.editKanban(uri + "#mission", { role: "steward", oldText: "Old mission", newText: "Clarified mission" });
		expect(result.requeued).toBe(true);
		if (!released) {
			expect(launches).toHaveLength(1);
			station.reconcileStage(id, initial.epoch, "devops", { ok: true, sessionRef: ref });
		}
		expect(station.executeTriageApply({ consume: [yielded.triageItem.id], emit: [] }).ok).toBe(true);
		expect(launches).toHaveLength(2);
		const follow = launches[1];
		expect(follow.epoch).toBeGreaterThan(initial.epoch);
		expect(follow.allowResume).toBe(true);
		expect(follow.prompt).toContain("Clarified mission");
		expect(follow.resumePrompt).toContain("Clarified mission");
		expect(station.snapshot().resurrectionsThisTurn).toBe(1);
		expect(station.executeFinish(id, initial.epoch, { status: "yield", report: "Late duplicate" }).code).toBe("CARD_STALE");
		expect(station.executeFinish(id, follow.epoch, { status: "done", report: "Clarification verified" }).ok).toBe(true);
	});
}

function start(station, review = true) {
	station.onUserPrompt();
	return station.executeTriageApply({ emit: [{ ...contract, review }] }).emitted[0].id;
}

test("yielded metadata edits stay archived; a contract write queues once within pause and budget limits", async () => {
	const { station, launches } = harness({ maxResurrections: 1 });
	const id = start(station, false);
	const uri = `kanban://${id}`;
	const first = launches[0];
	station.executeFinish(id, first.epoch, { status: "yield", report: "Needs clarification" });
	station.reconcileStage(id, first.epoch, "devops", { ok: true });
	const rename = station.editKanban(uri, { role: "steward", oldText: "Check the contract", newText: "Documented blocker" });
	expect(rename.ok).toBe(true);
	expect(station.cardView(id).card.column).toBe("yielded");
	station.onPauseToggle("soft");
	const doc = station.readKanban(uri);
	const write = await executeDocument({ engine: station }, "steward", "write", uri, { content: doc.content.replace("- Guard", "- New guard") });
	expect(write.details.requeued).toBe(true);
	expect(write.content[0].text).toContain("requeued");
	expect(station.cardView(id).card.column).toBe("todo");
	expect(launches).toHaveLength(1);
	station.onPauseToggle("resume");
	const follow = launches[1];
	expect(follow.prompt).toContain("New guard");
	station.executeFinish(id, follow.epoch, { status: "yield", report: "Another blocker" });
	station.reconcileStage(id, follow.epoch, "devops", { ok: true });
	const before = station.snapshot();
	expect(station.editKanban(uri + "#mission", { role: "steward", oldText: "Old mission", newText: "Unaffordable revision" }).code).toBe("RESURRECTION_LIMIT_EXCEEDED");
	expect(station.snapshot()).toEqual(before);
	expect(launches).toHaveLength(2);
});

function toReview(station, launches) {
	const id = start(station);
	const initial = launches[0];
	station.executeFinish(id, initial.epoch, { status: "done", report: "Ready" });
	station.reconcileStage(id, initial.epoch, "devops", { ok: true, sessionRef: ref, usage: { input: 500, output: 100 }, contextWindow: 1000 });
	return [id, launches[1]];
}

test("resurrect aborts active QA, fences stale results, and forwards exact edits after slot release", () => {
	const { station, launches } = harness();
	const [id, qa] = toReview(station, launches);
	const uri = `kanban://${id}`;
	expect(station.editKanban(`${uri}#mission`, { role: "steward", oldText: "Old mission", newText: "New mission" }).ok).toBe(true);
	expect(station.editKanban(uri, { role: "steward", oldText: "@owner local", newText: "@owner local | @estimate 3m" }).ok).toBe(true);
	const reopened = station.executeResurrect({ id, reason: "Recheck the edge", instructions: "Add the boundary constraint" });
	expect(reopened.card.epoch).toBe(qa.epoch + 1);
	expect(reopened.card.devopsReport).toBe("Ready");
	expect(qa.signal.aborted).toBe(true);
	expect(station.runningCount()).toBe(1);
	expect(launches).toHaveLength(2);
	expect(station.executeVerdict(id, qa.epoch, { decision: "APPROVE", report: "stale" }).code).toBe("CARD_STALE");
	station.reconcileStage(id, qa.epoch, "qa", { ok: false, error: "provider usage limit" });
	const follow = launches[2];
	expect(follow.epoch).toBe(qa.epoch + 2);
	expect(follow.allowResume).toBe(true);
	expect(follow.sessionRef).toEqual(ref);
	expect(follow.resumePrompt).toContain("Recheck the edge");
	expect(follow.resumePrompt).toContain("Add the boundary constraint");
	expect(follow.resumePrompt).toContain('mission: New mission');
	expect(follow.resumePrompt).toContain('estimatedMinutes: 3');
	expect(follow.prompt).toContain("## Mission\nNew mission");
	expect(follow.prompt).toContain("Add the boundary constraint");
	expect(station.cardView(id).card.pendingDevopsEdits).toBeUndefined();
	expect(station.snapshot().triage).toEqual([]);
	station.reconcileStage(id, qa.epoch, "qa", { ok: false, error: "insufficient_quota" });
	expect(station.snapshot().globalPause).toBe(false);
});

test("resurrecting running DevOps uses only the checkpoint at its departing epoch", () => {
	const { station, launches } = harness();
	const id = start(station, false);
	const initial = launches[0];
	station.reconcileDevOpsSessionRef(id, initial.epoch, ref);
	station.executeResurrect({ id, reason: "Change direction" });
	expect(initial.signal.aborted).toBe(true);
	expect(station.executeFinish(id, initial.epoch, { status: "done", report: "stale" }).code).toBe("CARD_STALE");
	station.reconcileDevOpsSessionRef(id, initial.epoch, { ...ref, compatibilityKey: "stale" });
	station.reconcileStage(id, initial.epoch, "devops", { aborted: true, sessionRef: { ...ref, compatibilityKey: "stale" } });
	expect(launches[1].sessionRef).toEqual(ref);
	expect(launches[1].allowResume).toBe(true);
});

test("QA REVISE warms the prior DevOps transcript and terminal context survives restore", () => {
	const { station, launches } = harness();
	const [id, qa] = toReview(station, launches);
	station.executeVerdict(id, qa.epoch, { decision: "REVISE", report: "Cover empty inputs" });
	station.reconcileStage(id, qa.epoch, "qa", { ok: true, usage: { input: 900 } });
	const next = launches[2];
	expect(next.allowResume).toBe(true);
	expect(next.sessionRef).toEqual(ref);
	expect(next.resumePrompt).toContain("QA REVISE feedback: Cover empty inputs");
	expect(next.resumePrompt).not.toContain(contract.mission);
	expect(next.prompt).toContain("Cover empty inputs");
	station.executeFinish(id, next.epoch, { status: "yield", report: "Need user approval" });
	station.reconcileStage(id, next.epoch, "devops", { ok: true });
	const restored = harness().station;
	expect(restored.restore(station.serializedBoard()).ok).toBe(true);
	expect(restored.cardView(id).card.contextUsage).toMatchObject({ tokens: 600, percent: 60 });
	expect(restored.boardView({ includeArchived: true }).columns.yielded[0].contextUsage.percent).toBe(60);
	expect(restored.readKanban(`kanban://${id}`).content).toContain("@contextUsage 600 tokens (60%)");
	expect(restored.cardView(id).card.devopsSessionRef).toEqual(ref);
});

test("paused resurrection preserves its budget, instructions, and edit journal through restart", () => {
	const { station, launches } = harness();
	const id = start(station, false);
	const { epoch } = launches[0];
	station.executeFinish(id, epoch, { status: "done", report: "Delivered" });
	station.reconcileStage(id, epoch, "devops", { sessionRef: ref });
	station.onPauseToggle("soft");
	const uri = `kanban://${id}#mission`;
	station.editKanban(uri, { role: "steward", oldText: "Old mission", newText: "Intermediate" });
	station.editKanban(uri, { role: "steward", oldText: "Intermediate", newText: "Final mission" });
	station.executeResurrect({ id, reason: "Follow up", instructions: "Confirm rollback" });
	const restored = harness();
	const snapshot = station.serializedBoard();
	expect(restored.station.restore(snapshot).ok).toBe(true);
	expect(restored.station.snapshot().resurrectionsThisTurn).toBe(1);
	expect(restored.station.cardView(id).card).toMatchObject({ resurrectCount: 1, lastResurrection: { reason: "Follow up" }, pendingResume: { instructions: "Confirm rollback" }, pendingDevopsEdits: { mission: { before: "Old mission", after: "Final mission" } } });
	restored.station.onPauseToggle("resume");
	expect(restored.launches[0].resumePrompt).toContain('mission: Final mission');
	expect(restored.launches[0].resumePrompt).toContain("Confirm rollback");
	expect(restored.station.cardView(id).card.pendingResume).toBeUndefined();
});

test("Steward tool is terse and guidance explains when a new card is preferable", () => {
	const engine = createEngine();
	const { station } = engine;
	station.onPauseToggle("soft");
	const id = start(station, false);
	station.executeCancel({ id });
	const result = engine.tools.find(({ name }) => name === "kanban_resurrect").execute("call", { id, reason: "private reason", instructions: "private instructions" });
	expect(result.content[0].text).toBe(`${id}→todo(resurrect#1)`);
	const guidance = buildStewardSystemPrompt();
	for (const part of ["ANY card", "<=70%", ">70%", "has pivoted", "emit a fresh card", "Edit `kanban://K-xxx` first"]) expect(guidance).toContain(part);
});
