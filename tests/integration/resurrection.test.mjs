import { expect, test } from "bun:test";
import { createEngine } from "../../src/index.mjs";
import { BoardStation } from "../../src/station/board-station.mjs";
import { buildStewardSystemPrompt } from "../../src/station/domain/prompts.mjs";

function harness() {
	const launches = [];
	const station = new BoardStation({ tickets: {
		runStage: (spec) => launches.push(spec), wakeSteward() {}, persistBoard() {}, publishBoard() {}, syncRunHold() {},
	} });
	return { station, launches };
}

const contract = { title: "Check the contract", mission: "Old mission", guards: ["Guard"], checks: ["Check"] };
const ref = { agentId: "K-001-devops", sessionFile: "/saved/K-001-devops.jsonl", compatibilityKey: "hash", model: "p/m", effort: "low" };

function start(station, review = true) {
	station.onUserPrompt();
	return station.executeTriageApply({ emit: [{ ...contract, review }] }).emitted[0].id;
}

function toReview(station, launches) {
	const id = start(station);
	const initial = launches[0];
	station.reconcileDevOpsGoal(id, initial.epoch, "complete", { text: "Ready" });
	station.reconcileStage(id, initial.epoch, "devops", { ok: true, sessionRef: ref, usage: { input: 500, output: 100 }, contextWindow: 1000 });
	return [id, launches[1]];
}

test("resurrect aborts active QA, fences stale results, and forwards exact edits after slot release", () => {
	const { station, launches } = harness();
	const [id, qa] = toReview(station, launches);
	const qaRef = { ...ref, agentId: id + "-qa" };
	station.reconcileContextManifest(id, qa.epoch, "qa", { "SKILL.md": "prior" }, { lastEntryId: "previous", messageCount: 1 }, qaRef);
	const file = `kanban://${id}/notes.md`;
	station.recordKanbanFileChange({ entity: id, file, before: "Old note", after: "New note" });
	const reopened = station.executeResurrect({ id, reason: "Recheck the edge", instructions: "Add the boundary constraint" });
	expect(reopened.card.epoch).toBe(qa.epoch + 1);
	expect(reopened.card.devopsReport).toBe("Ready");
	expect(qa.signal.aborted).toBe(true);
	station.reconcileContextManifest(id, qa.epoch, "qa", {}, null, qaRef);
	expect(station.cardView(id).card.qaSessionRef).toBeUndefined();
	expect(station.cardView(id).card.qaContextManifest).toBeUndefined();
	expect(station.cardView(id).card.qaChronicleCursor).toBeUndefined();
	expect(station.runningCount()).toBe(1);
	expect(launches).toHaveLength(2);
	expect(station.executeVerdict(id, qa.epoch, "APPROVE", { text: "stale" }).code).toBe("CARD_STALE");
	station.reconcileStage(id, qa.epoch, "qa", { ok: false, error: "provider usage limit" });
	const spec = launches[2];
	const follow = { ...spec, ...spec.buildPrompt(undefined, "New opaque contract", station.captureStageFileChanges(id, spec.epoch)) };
	expect(follow.epoch).toBe(qa.epoch + 2);
	expect(follow.allowResume).toBe(true);
	expect(follow.sessionRef).toEqual(ref);
	expect(follow.resumePrompt).toContain("Recheck the edge");
	expect(follow.resumePrompt).toContain("Add the boundary constraint");
	expect(follow.resumePrompt).toContain(file);
	expect(follow.resumePrompt).toContain("+New note");
	expect(follow.prompt).toContain("New opaque contract");
	expect(follow.prompt).toContain("Add the boundary constraint");
	expect(station.cardView(id).card.pendingFileChanges).toBeUndefined();
	expect(station.snapshot().triage).toEqual([]);
	station.reconcileStage(id, qa.epoch, "qa", { ok: false, error: "insufficient_quota" });
	expect(station.snapshot().globalPause).toBe(false);
});

test("resurrecting running DevOps discards the interrupted transcript checkpoint", () => {
	const { station, launches } = harness();
	const id = start(station, false);
	const initial = launches[0];
	station.reconcileDevOpsSessionRef(id, initial.epoch, ref);
	station.executeResurrect({ id, reason: "Change direction" });
	expect(initial.signal.aborted).toBe(true);
	expect(station.reconcileDevOpsGoal(id, initial.epoch, "complete", { text: "stale" }).code).toBe("CARD_STALE");
	station.reconcileDevOpsSessionRef(id, initial.epoch, { ...ref, compatibilityKey: "stale" });
	station.reconcileStage(id, initial.epoch, "devops", { aborted: true, sessionRef: { ...ref, compatibilityKey: "stale" } });
	expect(launches[1].sessionRef).toBeNull();
	expect(launches[1].buildPrompt(undefined, launches[1].document).allowResume).toBe(false);
});

test("QA REVISE warms the prior DevOps transcript and terminal context survives restore", () => {
	const { station, launches } = harness();
	const [id, qa] = toReview(station, launches);
	station.executeVerdict(id, qa.epoch, "REVISE", { text: "Cover empty inputs" });
	station.reconcileStage(id, qa.epoch, "qa", { ok: true, usage: { input: 900 } });
	const spec = launches[2];
	const next = { ...spec, ...spec.buildPrompt(undefined, spec.document) };
	expect(next.allowResume).toBe(true);
	expect(next.sessionRef).toEqual(ref);
	expect(next.resumePrompt).toContain("QA REVISE feedback: Cover empty inputs");
	expect(next.resumePrompt).not.toContain(contract.mission);
	expect(next.prompt).toContain("Cover empty inputs");
	station.reconcileDevOpsGoal(id, next.epoch, "pause", { text: "Need user approval" });
	station.reconcileStage(id, next.epoch, "devops", { ok: true });
	const restored = harness().station;
	expect(restored.restore(station.serializedBoard()).ok).toBe(true);
	expect(restored.cardView(id).card.contextUsage).toMatchObject({ tokens: 600, percent: 60 });
	expect(restored.boardView({ includeArchived: true }).columns.yielded[0].contextUsage.percent).toBe(60);
	expect(restored.cardView(id).card.devopsSessionRef).toEqual(ref);
});

test("warm DevOps embeds only changed shared files and fresh QA gets the full shared set", () => {
	const { station, launches } = harness();
	const id = start(station, true);
	const initial = launches[0];
	const original = [
		{ path: "SKILL.md", text: "ORIGINAL CONTRACT", hash: "a".repeat(64) },
		{ path: "constant.md", text: "KEEP THIS", hash: "b".repeat(64) },
		{ path: "removed.md", text: "REMOVE THIS", hash: "c".repeat(64) },
	];
	const admitted = initial.buildPrompt(original, initial.document);
	for (const { text } of original) expect(admitted.prompt).toContain(text);
	expect(station.cardView(id).card.devopsContextManifest).toBeUndefined();
	station.reconcileContextManifest(id, initial.epoch, "devops", admitted.contextManifest);
	station.reconcileDevOpsSessionRef(id, initial.epoch, ref);
	station.reconcileDevOpsGoal(id, initial.epoch, "complete", { text: "Finished work", siblings: ["proof.txt"] });
	station.reconcileStage(id, initial.epoch, "devops", { ok: true, sessionRef: ref });
	const qa = launches[1];
	const current = [
		{ path: "SKILL.md", text: "UPDATED CONTRACT", hash: "d".repeat(64) },
		original[1],
		{ path: "nested/new.md", text: "NEW SUPPORT", hash: "e".repeat(64) },
		{ path: "opaque.bin" },
	];
	const review = qa.buildPrompt(current, qa.document);
	expect(review.prompt).toContain("KEEP THIS");
	expect(review.prompt).not.toContain("Finished work");
	expect(review.prompt).not.toContain(`kanban://${id}/devops/proof.txt`);
	station.reconcileContextManifest(id, qa.epoch, "qa", review.contextManifest);
	station.executeVerdict(id, qa.epoch, "REVISE", { text: "  Exact feedback\n" });
	station.reconcileStage(id, qa.epoch, "qa", { ok: true });
	const resumed = launches[2].buildPrompt(current, initial.document);
	expect(resumed.resumePrompt).toContain("UPDATED CONTRACT");
	expect(resumed.resumePrompt).toContain("NEW SUPPORT");
	expect(resumed.resumePrompt).toContain(`Removed from the card: kanban://${id}/removed.md`);
	expect(resumed.resumePrompt).toContain(`Not embedded (non-text or exceeds prompt limits): kanban://${id}/opaque.bin`);
	expect(resumed.resumePrompt).not.toContain("KEEP THIS");
	expect(resumed.prompt).toContain("KEEP THIS");
	const restored = harness().station;
	expect(restored.restore(station.serializedBoard()).ok).toBe(true);
	expect(restored.cardView(id).card).toMatchObject({ devopsContextManifest: admitted.contextManifest, qaContextManifest: review.contextManifest, lastFeedback: "  Exact feedback\n" });
});

test("paused resurrection preserves its budget, instructions, and edit journal through restart", () => {
	const { station, launches } = harness();
	const id = start(station, false);
	const { epoch } = launches[0];
	station.reconcileDevOpsGoal(id, epoch, "complete", { text: "Delivered" });
	station.reconcileStage(id, epoch, "devops", { sessionRef: ref });
	station.onPauseToggle("soft");
	const file = `kanban://${id}/SKILL.md`;
	station.recordKanbanFileChange({ entity: id, file, before: "Old mission", after: "Intermediate" });
	station.recordKanbanFileChange({ entity: id, file, before: "Intermediate", after: "Final mission" });
	station.executeResurrect({ id, reason: "Follow up", instructions: "Confirm rollback" });
	const restored = harness();
	const snapshot = station.serializedBoard();
	expect(restored.station.restore(snapshot).ok).toBe(true);
	expect(restored.station.snapshot().resurrectionsThisTurn).toBe(1);
	expect(restored.station.cardView(id).card).toMatchObject({ resurrectCount: 1, lastResurrection: { reason: "Follow up" }, pendingResume: { instructions: "Confirm rollback" }, pendingFileChanges: [{ path: file, diff: expect.stringContaining("+Intermediate") }, { path: file, diff: expect.stringContaining("+Final mission") }] });
	restored.station.onPauseToggle("resume");
	const spec = restored.launches[0];
	const changes = restored.station.captureStageFileChanges(id, spec.epoch);
	const { resumePrompt } = spec.buildPrompt(undefined, "Final mission", changes);
	expect(resumePrompt).toContain("+Final mission");
	expect(resumePrompt).toContain("Confirm rollback");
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
