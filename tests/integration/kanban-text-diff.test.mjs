import { expect, test } from "bun:test";
import { formatTextChange } from "../../src/station/domain/text-diff.mjs";
import { BoardStation } from "../../src/station/board-station.mjs";
import { createEngine } from "../../src/index.mjs";
import { getProcessRegistry, resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";

 test("localized changes form bounded hunks and scalar changes stay concise", () => {
	const original = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
	const changed = [...original]; changed[9] = "changed ten"; changed[44] = "changed forty-five";
	const patch = formatTextChange(original.join("\n"), changed.join("\n"));
	expect(patch.match(/@@ -/g)).toHaveLength(2);
	expect(patch).toContain("-line 10\n+changed ten");
	expect(patch).not.toContain("line 27");
	expect(formatTextChange("todo", "done")).toBe("done");
	expect(formatTextChange("same", "same")).toBeNull();
});

test("empty, newline, marker and Unicode changes remain unambiguous", () => {
	const text = "+加号\n-减号\n@@ 标题\n你好世界";
	expect(formatTextChange("", text)).toContain("++加号\n+-减号\n+@@ 标题");
	expect(formatTextChange(text, "")).toContain("-你好世界\n\\ No newline at end of file");
	expect(formatTextChange("x".repeat(20000), "y".repeat(20000))).toContain("-xxx");
	const patch = formatTextChange("你好\n世界", "你好\n世界\n");
	expect(patch).toContain("-世界\n\\ No newline at end of file\n+世界");
});

test("empty-text hunks use standard zero and single-line ranges", () => {
	const oneLine = "long ".repeat(33);
	expect(formatTextChange("", oneLine)).toStartWith("@@ -0,0 +1 @@\n+");
	expect(formatTextChange(oneLine, "")).toStartWith("@@ -1 +0,0 @@\n-");
	expect(formatTextChange("", "first\nsecond\n")).toStartWith("@@ -0,0 +1,2 @@\n");
	expect(formatTextChange("first\nsecond\n", "")).toStartWith("@@ -1,2 +0,0 @@\n");
});

test("large rewrites are deterministic and bounded", () => {
	const a = Array.from({ length: 2000 }, (_, i) => `old ${i}`).join("\n");
	const b = Array.from({ length: 2000 }, (_, i) => `new ${i}`).join("\n");
	const result = formatTextChange(a, b);
	expect(result).toBe(formatTextChange(a, b));
	expect(result.length).toBeLessThan(12100);
	expect(result).toContain("patch truncated");
});

test("native delta steering never queues on an idle, stale, or unbound worker", () => {
	resetProcessRegistry();
	try {
		const registry = getProcessRegistry();
		const engine = createEngine();
		let active = true;
		const binding = { isActive: () => active };
		const messages = [];
		const nativeAgent = { state: { isStreaming: false }, steer: (msg) => messages.push(msg.content) };
		const session = { engine, subscriberId: "sub", agentId: "agent", cardId: "K-001", role: "qa", binding, nativeAgent, pending: [],
			pi: { sendUserMessage() { throw new Error("must not wake an idle native agent"); } } };
		const delivery = [{ subscriberId: "sub", deltas: [{ entity: "K-001", op: "updated", boardRevision: 20, changes: { column: "done" } }] }];
		expect(registry.registerSession(engine, session)).toBe(false);
		registry.bindAgent("agent", binding);
		expect(registry.registerSession(engine, session)).toBe(true);
		expect(registry.canSteer(engine, "sub")).toBe(false);
		registry.broadcastDeltas(engine, delivery);
		expect(messages).toEqual([]);
		nativeAgent.state.isStreaming = true;
		registry.broadcastDeltas(engine, delivery);
		expect(messages).toEqual([expect.stringContaining("column: done")]);
		active = false;
		registry.broadcastDeltas(engine, delivery);
		registry.unbindAgent("agent", binding);
		registry.broadcastDeltas(engine, delivery);
		expect(messages).toHaveLength(1);
	} finally { resetProcessRegistry(); }
});

test("card edit reaches subscribed host notification and resurrection resume", () => {
	resetProcessRegistry();
	const launches = [], delivered = [];
	const registry = getProcessRegistry();
	const engine = createEngine({ onDelta: (batch) => registry.broadcastDeltas(engine, batch), canDeliverDelta: () => true });
	const station = engine.station;
	station.onPauseToggle("soft"); station.onUserPrompt();
	const original = Array.from({ length: 55 }, (_, i) => `mission line ${i}`).join("\n");
	const id = station.executeTriageApply({ emit: [{ title: "Test", mission: original, guards: ["guard"], checks: ["check"] }] }).emitted[0].id;
	const binding = { role: "devops", cardId: id };
	registry.bindAgent("reader", binding);
	registry.registerSession(engine, { subscriberId: "reader", agentId: "reader", binding, engine, role: "devops", cardId: id, pending: [], pi: { sendUserMessage: (text) => delivered.push(text) } });
	const updated = original.replace("mission line 10", "changed line 10").replace("mission line 45", "changed line 45");
	engine.recordKanbanFileChange({ entity: id, file: `kanban://${id}/SKILL.md`, before: original, after: updated });
	expect(delivered.join("\n")).toContain("@@ -");
	expect(delivered.join("\n")).toContain("-mission line 10");
	registry.unregisterSession(engine, "reader"); resetProcessRegistry();
	const tickets = { runStage: (spec) => launches.push(spec), wakeSteward() {}, persistBoard() {}, publishBoard() {}, syncRunHold() {} };
	const board = new BoardStation({ tickets });
	board.onUserPrompt();
	const card = board.executeTriageApply({ emit: [{ title: "Test", mission: original, guards: ["guard"], checks: ["check"], review: false }] }).emitted[0].id;
	board.recordKanbanFileChange({ entity: card, file: `kanban://${card}/SKILL.md`, before: original, after: updated });
	board.executeResurrect({ id: card, reason: "continue" });
	board.reconcileStage(card, launches[0].epoch, "devops", { aborted: true });
	const spec = launches[1];
	const { resumePrompt } = spec.buildPrompt(undefined, updated, board.captureStageFileChanges(card, spec.epoch));
	expect(resumePrompt).toContain("@@ -");
	expect(resumePrompt).toContain("-mission line 45");
});
