// Unit tests for `todo://` field paths, parallel session-local draft cross-references,
// directory-listing denial, YAML read-only guard, and role write restrictions.

import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/index.mjs";

describe("todo:// virtual whiteboard rules", () => {
	test("resync baseline keeps current counts and entities without legacy count aliases", () => {
		const { station } = createEngine();
		station.recordUserFact("Implement feature");
		station.subscribe("steward", "*");
		station.markNeedsFullResync("steward");
		const { baseline } = station.drainDeltas("steward");
		expect(baseline).toContain("factsOpen: 1");
		expect(baseline).toContain("F-001:");
		expect(baseline).toContain("Implement feature");
		expect(baseline).not.toMatch(/^  (triage|todo|inProgress|inReview|done|blocked):/m);
	});

	test("forbids directory listing (`todo://`, `todo://index`, trailing slash) and unknown IDs", () => {
		const { station } = createEngine();
		for (const bad of ["todo://", "todo:///", "todo://index", "todo://T-001/", "todo://T-999"]) {
			expect(station.readUri(bad, { role: "steward" }).ok).toBe(false);
		}
	});

	test("resolves parallel out-of-order `todo://new:<slug>/*` cross-references atomically in a single batch", () => {
		const { station } = createEngine();
		station.recordUserFact("First sentence. Second sentence.");

		// Write `new:second` referencing `new:first` BEFORE `new:first` is written!
		expect(station.writeUri("todo://new:second/key", "new:first", { role: "steward", sessionKey: "s1" }).staged).toBe(true);
		expect(station.writeUri("todo://new:second/depend", "new:first", { role: "steward", sessionKey: "s1" }).staged).toBe(true);
		expect(station.writeUri("todo://new:second/value", "Build consumer on first", { role: "steward", sessionKey: "s1" }).staged).toBe(true);

		// Now complete `new:first` -> both `new:first` (T-001) and `new:second` (T-002) commit together!
		expect(station.writeUri("todo://new:first/key", "First sentence.", { role: "steward", sessionKey: "s1" }).staged).toBe(true);
		const commitRes = station.writeUri("todo://new:first/value", "Build base module", { role: "steward", sessionKey: "s1" });
		expect(commitRes.ok).toBe(true);
		expect(commitRes.staged).toBe(false);
		expect(commitRes.committed.map((c) => c.todo.id)).toEqual(["T-001", "T-002"]);

		// YAML rendering of T-001 is strictly 2 lines (`key:` and `value:`)
		const yaml1 = station.readUri("todo://T-001", { role: "steward" });
		expect(yaml1.ok).toBe(true);
		expect(yaml1.text).toBe("key: First sentence.\nvalue: Build base module\n");

		// Marking an undispatched Todo done is rejected (explicit dispatch required even for self-assigned work)
		expect(station.writeUri("todo://T-001/status", "done", { role: "steward" }).code).toBe("DISPATCH_REQUIRED");

		// Explicitly self-dispatch T-001 -> W-001 runs inline without launching a background worker
		const selfDisp = station.executeDispatch({ todos: ["T-001"], model: "self" }, { toolCallId: "call-disp-1" });
		expect(selfDisp.ok).toBe(true);
		expect(selfDisp.worker).toMatchObject({
			id: "W-001",
			status: "running",
			self: true,
			model: "self",
			dispatchToolCallId: "call-disp-1",
		});

		// T-002 has unfinished depend: [T-001]; once T-001 is marked done, W-001 auto-completes and depend disappears from YAML!
		expect(station.readUri("todo://T-002/depend", { role: "steward" }).text).toBe("T-001");
		const doneRes = station.writeUri("todo://T-001/status", "done", { role: "steward" });
		expect(doneRes.newlyReady).toEqual(["T-002"]);
		expect(doneRes.completedSelfWorkers).toHaveLength(1);
		expect(doneRes.completedSelfWorkers[0]).toMatchObject({ id: "W-001", status: "completed", self: true });
		expect(station.snapshot().workers[0].status).toBe("completed");
		expect(station.readUri("todo://T-002/depend", { role: "steward" }).text).toBe("");
		expect(station.readUri("todo://T-002", { role: "steward" }).text).toBe("key:\n  - T-001\nvalue: Build consumer on first\n");
	});

	test("YAML whole-entity URI is read-only; Workers cannot modify /status or existing Todo contracts", () => {
		const { station } = createEngine();
		station.recordUserFact("Implement feature");
		station.writeUri("todo://new:1/key", "Implement feature", { role: "steward" });
		station.writeUri("todo://new:1/value", "Feature passes check", { role: "steward" });
		station.executeDispatch({ todos: ["T-001"] });

		// Whole-entity YAML path cannot be written or edited even by Steward
		expect(station.writeUri("todo://T-001", "key: x\nvalue: y", { role: "steward" }).code).toBe("YAML_READ_ONLY");
		expect(station.editUri("todo://T-001", { oldString: "Feature", newString: "Other" }, { role: "steward" }).code).toBe("YAML_READ_ONLY");

		// Worker W-001 cannot write /status or /value on T-001, nor modify immutable Fact F-001
		const workerCaller = { role: "worker", workerId: "W-001", epoch: 1, sessionKey: "W-001" };
		expect(station.writeUri("todo://T-001/status", "done", workerCaller).code).toBe("ROLE_FORBIDDEN");
		expect(station.writeUri("todo://T-001/value", "Weakened check", workerCaller).code).toBe("ROLE_FORBIDDEN");
		expect(station.writeUri("todo://F-001/value", "Tampered", { role: "steward" }).code).toBe("FACT_IMMUTABLE");

		// Worker CAN create a deduced Todo on the shared whiteboard, waking Steward!
		expect(station.writeUri("todo://new:sub/key", "T-001", workerCaller).ok).toBe(true);
		const subCommit = station.writeUri("todo://new:sub/value", "Add helper infrastructure", workerCaller);
		expect(subCommit.ok).toBe(true);
		expect(subCommit.entityId).toBe("T-002");
	});
});
