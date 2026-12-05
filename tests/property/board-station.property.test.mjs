// Property-based invariant tests for Herdchestra 3 v4.0.0 (`F / T / A / W` TodoStation).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
	deserializeBoardSnapshot,
	hydrateFromJournal,
	JOURNAL_CUSTOM_TYPE,
	serializeJournalEntry,
} from "../../src/station/domain/board-codec.mjs";
import { computeFactCoverage } from "../../src/station/domain/fact-coverage.mjs";
import {
	computeClosure,
	computeReadyFrontier,
	hasDependCycle,
	hasKeyCycle,
} from "../../src/station/domain/todo-dag.mjs";
import { isUsageLimitError } from "../../src/station/domain/usage-limit.mjs";
import { TodoStation } from "../../src/station/todo-station.mjs";

function createHarness({ limits = {}, interactive = true } = {}) {
	let now = 1_000_000;
	const workerSpecs = [];
	const wakes = [];
	const journals = [];
	const runHolds = [];
	const publishes = [];
	const logs = [];

	const station = new TodoStation({
		limits,
		clock: () => {
			now += 10;
			return now;
		},
		isInteractive: () => interactive,
		tickets: {
			runWorker: (spec) => workerSpecs.push(spec),
			wakeSteward: (plan) => wakes.push(plan),
			persistJournal: (item) => {
				journals.push(item);
				station.reconcileJournal({ revision: item.revision, ok: true });
			},
			syncRunHold: (active) => runHolds.push(active),
			publishBoard: (snap) => publishes.push(snap),
			publishWorkerLog: (entry) => logs.push(entry),
		},
	});

	return {
		station,
		workerSpecs,
		wakes,
		journals,
		runHolds,
		publishes,
		logs,
	};
}

describe("P1: Fact verbatim character coverage & automatic completion", () => {
	test("splitting any user string into verbatim slices separated by whitespace achieves 100% coverage; dropping a slice keeps Fact open", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.string({ minLength: 1, maxLength: 24 }).filter((s) => /\S/.test(s) && !/\s/.test(s)),
					{ minLength: 2, maxLength: 6 },
				),
				fc.array(fc.constantFrom(" ", "  ", "\n", "\n\n", "\t"), { minLength: 2, maxLength: 6 }),
				(words, seps) => {
					const uniqueWords = [...new Set(words)];
					if (uniqueWords.length < 2) return;
					const raw = uniqueWords.map((w, i) => (i === 0 ? w : `${seps[i % seps.length]}${w}`)).join("");

					const h = createHarness();
					const factRes = h.station.recordUserFact(raw);
					expect(factRes.ok).toBe(true);
					const factId = factRes.fact.id;

					// Cover all except the last unique token -> must still be open!
					for (let i = 0; i < uniqueWords.length - 1; i += 1) {
						h.station.writeUri(`todo://new:s${i}/source`, factId, { role: "steward" });
						h.station.writeUri(`todo://new:s${i}/key`, uniqueWords[i], { role: "steward" });
						const wRes = h.station.writeUri(`todo://new:s${i}/value`, `Accept ${i}`, { role: "steward" });
						expect(wRes.ok).toBe(true);
					}

					const partialCov = computeFactCoverage(factRes.fact, h.station.snapshot().todos);
					// Unless the last word is a substring of an earlier word, coverage is incomplete.
					const accidentallyCovered = uniqueWords.slice(0, -1).some((prev) => prev.includes(uniqueWords.at(-1)));
					if (!accidentallyCovered) {
						expect(partialCov.covered).toBe(false);
						expect(partialCov.status).toBe("open");
						expect(partialCov.uncoveredSnippets.length).toBeGreaterThan(0);
					}

					// Cover the final token -> 100% covered!
					const lastIdx = uniqueWords.length - 1;
					h.station.writeUri(`todo://new:s${lastIdx}/source`, factId, { role: "steward" });
					h.station.writeUri(`todo://new:s${lastIdx}/key`, uniqueWords[lastIdx], { role: "steward" });
					expect(h.station.writeUri(`todo://new:s${lastIdx}/value`, "Accept final", { role: "steward" }).ok).toBe(true);

					const snapCovered = h.station.snapshot();
					expect(snapCovered.facts[0].covered).toBe(true);
					expect(snapCovered.facts[0].status).toBe("covered");

					// Explicitly self-dispatch all Todos, then mark them done -> Fact automatically becomes done!
					expect(
						h.station.executeDispatch({
							todos: snapCovered.todos.map((t) => t.id),
							model: "self",
						}).ok,
					).toBe(true);
					for (const t of snapCovered.todos) {
						expect(h.station.writeUri(`todo://${t.id}/status`, "done", { role: "steward" }).ok).toBe(true);
					}
					expect(h.station.snapshot().facts[0].status).toBe("done");
				},
			),
			{ numRuns: 80 },
		);
	});
});

describe("P2: Dual-DAG acyclicity & Ready Frontier invariants", () => {
	test("arbitrary /key and /depend mutations never admit a cycle in either DAG", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						fromIdx: fc.integer({ min: 0, max: 4 }),
						toIdx: fc.integer({ min: 0, max: 4 }),
						kind: fc.constantFrom("depend", "key"),
					}),
					{ minLength: 1, maxLength: 20 },
				),
				(ops) => {
					const h = createHarness();
					h.station.recordUserFact("alpha beta gamma delta epsilon");
					const words = ["alpha", "beta", "gamma", "delta", "epsilon"];
					const ids = [];
					for (let i = 0; i < words.length; i += 1) {
						h.station.writeUri(`todo://new:t${i}/key`, words[i], { role: "steward" });
						const res = h.station.writeUri(`todo://new:t${i}/value`, `Criterion ${i}`, { role: "steward" });
						ids.push(res.entityId);
					}

					for (const op of ops) {
						const src = ids[op.fromIdx];
						const dst = ids[op.toIdx];
						h.station.writeUri(`todo://${src}/${op.kind}`, dst, { role: "steward" });

						const snap = h.station.snapshot();
						for (const t of snap.todos) {
							if (t.kind === "derived") {
								expect(hasKeyCycle(t.id, t.key, snap.todos, snap.assumptions)).toBe(false);
							}
							expect(hasDependCycle(t.id, t.dependAll, snap.todos)).toBe(false);
						}
					}
				},
			),
			{ numRuns: 80 },
		);
	});
});

describe("P3: Transitive closure (`for` closure) topological completeness", () => {
	test("closure includes every upstream Fact, Todo, and Assumption strictly before its dependents with zero duplicates", () => {
		const h = createHarness();
		h.station.recordUserFact("Build parser and serializer.");
		h.station.writeUri("todo://new:root1/key", "Build parser", { role: "steward" });
		const r1 = h.station.writeUri("todo://new:root1/value", "Parser handles tokens", { role: "steward" });
		h.station.writeUri("todo://new:root2/key", "and serializer.", { role: "steward" });
		const r2 = h.station.writeUri("todo://new:root2/value", "Serializer emits bytes", { role: "steward" });

		// Dispatch T-001 -> W-001 -> Worker emits Assumption A-001
		const disp = h.station.executeDispatch({ todos: [r1.entityId], model: "kw92/lazy/argon:low" });
		expect(disp.ok).toBe(true);
		const side = h.station.executeSide("W-001", 1, {
			todos: [r1.entityId],
			body: "Discovered UTF-8 boundary constraint",
		});
		expect(side.ok).toBe(true);

		// Derived T-003 cites [T-002, A-001]
		h.station.writeUri("todo://new:d3/key", `${r2.entityId}, ${side.assumption.id}`, { role: "steward" });
		const d3 = h.station.writeUri("todo://new:d3/value", "Handle UTF-8 boundary in serializer", { role: "steward" });
		expect(d3.ok).toBe(true);

		const snap = h.station.snapshot();
		const closure = computeClosure(snap, [d3.entityId]);
		expect(closure.ok).toBe(true);
		const order = closure.ids;
		expect(new Set(order).size).toBe(order.length);
		expect(order).toEqual(["F-001", "T-002", "T-001", "A-001", "T-003"]);
		expect(order.indexOf("F-001")).toBeLessThan(order.indexOf("T-001"));
		expect(order.indexOf("F-001")).toBeLessThan(order.indexOf("T-002"));
		expect(order.indexOf("T-001")).toBeLessThan(order.indexOf("A-001"));
		expect(order.indexOf("A-001")).toBeLessThan(order.indexOf("T-003"));
		expect(order.indexOf("T-002")).toBeLessThan(order.indexOf("T-003"));
	});
});

describe("P4: Official JSONL journal round-trip & branch sequence floor", () => {
	test("journal serialization round-trips cleanly and branch rewind preserves monotonic ID floors across branches", () => {
		const h = createHarness();
		h.station.recordUserFact("Task A and Task B");
		h.station.writeUri("todo://new:a/key", "Task A", { role: "steward" });
		h.station.writeUri("todo://new:a/value", "Criterion A", { role: "steward" });
		const branchPointEntry = {
			type: "custom",
			customType: JOURNAL_CUSTOM_TYPE,
			data: h.station.serializedJournalEntry(),
		};

		// Advance further on branch 1 (allocating T-002, W-001, A-001)
		h.station.writeUri("todo://new:b/key", "and Task B", { role: "steward" });
		h.station.writeUri("todo://new:b/value", "Criterion B", { role: "steward" });
		h.station.executeDispatch({ todos: ["T-001"] });
		h.station.executeSide("W-001", 1, { todos: ["T-001"], body: "Branch 1 finding" });
		const branch1TipEntry = {
			type: "custom",
			customType: JOURNAL_CUSTOM_TYPE,
			data: h.station.serializedJournalEntry(),
		};

		const roundTrip = deserializeBoardSnapshot(branch1TipEntry.data, { now: 2_000_000 });
		expect(roundTrip.ok).toBe(true);
		// Running W-001 safely recovers to paused on cold restore
		expect(roundTrip.state.workers[0].status).toBe("paused");

		// Rewind to branchPointEntry while allEntries still includes branch1TipEntry:
		// Active state has only T-001, YET nextTodoSeq outranks T-002 -> next minted Todo is T-003!
		const rewound = hydrateFromJournal({
			branchEntries: [branchPointEntry],
			allEntries: [branchPointEntry, branch1TipEntry],
			now: 3_000_000,
		});
		expect(rewound.ok).toBe(true);
		expect(rewound.state.todos.map((t) => t.id)).toEqual(["T-001"]);
		expect(rewound.state.nextTodoSeq).toBe(3);
		expect(rewound.state.nextWorkerSeq).toBe(2);
		expect(rewound.state.nextAssumptionSeq).toBe(2);
	});
});

describe("P5: Epoch fencing & usage-limit circuit breaker", () => {
	test("stale Worker epoch calls are fenced and 429 usage limits trigger globalPause cleanly", () => {
		const h = createHarness();
		h.station.recordUserFact("Run job");
		h.station.writeUri("todo://new:1/key", "Run job", { role: "steward" });
		h.station.writeUri("todo://new:1/value", "Job succeeds", { role: "steward" });
		h.station.executeDispatch({ todos: ["T-001"] });

		// Cancel bumps epoch from 1 -> 2; stale epoch 1 side/stage reconciliations are fenced!
		expect(h.station.executeCancel({ id: "W-001" }).ok).toBe(true);
		expect(h.station.executeSide("W-001", 1, { todos: ["T-001"], body: "late" }).ok).toBe(false);
		expect(h.station.reconcileWorkerStage("W-001", 1, { ok: true, text: "late" }).released).toBe(true);
		expect(h.station.reconcileWorkerStage("W-001", 1, { ok: true, text: "late" }).released).toBe(false);
		expect(h.station.snapshot().workers[0].status).toBe("cancelled");
		expect(h.station.snapshot().assumptions).toHaveLength(0);
		expect(computeReadyFrontier(h.station.snapshot())).toEqual(["T-001"]);

		// Resurrect W-001 and simulate 429 rate-limit exit -> globalPause
		const res = h.station.executeResurrect({ id: "W-001", todos: ["T-001"] });
		expect(res.ok).toBe(true);
		const latestEpoch = h.workerSpecs.at(-1).epoch;
		expect(isUsageLimitError("429 Too Many Requests: quota exceeded")).toBe(true);
		h.station.reconcileWorkerStage("W-001", latestEpoch, {
			ok: false,
			error: "429 Too Many Requests: quota exceeded",
		});
		const snap = h.station.snapshot();
		expect(snap.globalPause).toBe(true);
		expect(snap.workers[0].status).toBe("queued");
	});
});

describe("P6: Standard task completion, side deduplication, and DAG-driven Assumption auto-ack", () => {
	test("standard Worker exit emits one complete Assumption, suppresses duplicate exit frames after covering todo_side, and auto-acks resolved Assumptions", () => {
		const h = createHarness();
		h.station.recordUserFact("Step one. Step two. Step three.");
		h.station.writeUri("todo://new:1/key", "Step one.", { role: "steward" });
		h.station.writeUri("todo://new:1/value", "Verify step 1", { role: "steward" });
		h.station.writeUri("todo://new:2/key", "Step two.", { role: "steward" });
		h.station.writeUri("todo://new:2/value", "Verify step 2", { role: "steward" });
		h.station.writeUri("todo://new:3/key", "Step three.", { role: "steward" });
		h.station.writeUri("todo://new:3/value", "Verify step 3", { role: "steward" });

		// 1. Standard task completion (no todo_side) -> W-001 completed + exact 1 Assumption A-001 (complete)
		h.station.executeDispatch({ todos: ["T-001"] });
		h.station.reconcileWorkerStage("W-001", 1, { ok: true, text: "Step 1 verified" });
		let snap = h.station.snapshot();
		expect(snap.workers[0].status).toBe("completed");
		expect(snap.assumptions).toHaveLength(1);
		expect(snap.assumptions[0]).toMatchObject({ id: "A-001", kind: "complete", key: ["T-001"], value: "Step 1 verified", ack: false });

		// Unseen (!presented) Assumption is NOT silently acked before Steward sees it
		const wakeEpoch1 = h.wakes.at(-1).wakeEpoch;
		expect(h.station.claimWakeBatch(wakeEpoch1).claimed).toBe(true);
		// Once presented, marking T-001 done automatically acknowledges A-001!
		h.station.writeUri("todo://T-001/status", "done", { role: "steward" });
		expect(h.station.snapshot().assumptions[0].ack).toBe(true);

		// 2. Worker calls todo_side covering T-002, then exits cleanly -> NO duplicate complete Assumption!
		h.station.executeDispatch({ todos: ["T-002"] });
		h.station.executeSide("W-002", 1, { todos: ["T-002"], body: "Step 2 side report" });
		const wakeEpoch2 = h.wakes.at(-1).wakeEpoch;
		expect(h.station.claimWakeBatch(wakeEpoch2).claimed).toBe(true);
		// Steward cites A-002 in a derived Todo -> A-002 auto-acks!
		h.station.writeUri("todo://new:d/key", "T-002, A-002", { role: "steward" });
		h.station.writeUri("todo://new:d/value", "Derived follow-up", { role: "steward" });
		expect(h.station.snapshot().assumptions[1].ack).toBe(true);
		// W-002 now finishes its turn with post-tool wrapper prose -> zero redundant A-003 minted!
		h.station.reconcileWorkerStage("W-002", 1, { ok: true, text: "Submitted via todo_side." });
		snap = h.station.snapshot();
		expect(snap.workers[1].status).toBe("completed");
		expect(snap.assumptions).toHaveLength(2);

		// 3. Multi-Todo Worker covers T-002 via todo_side and finishes T-003 in final text -> A-003 scoped only to [T-003]!
		h.station.executeDispatch({ todos: ["T-002", "T-003"] });
		h.station.executeSide("W-003", 1, { todos: ["T-002"], body: "T-002 re-verified" });
		h.station.reconcileWorkerStage("W-003", 1, { ok: true, text: "T-003 final verification" });
		snap = h.station.snapshot();
		expect(snap.assumptions).toHaveLength(4);
		expect(snap.assumptions[3]).toMatchObject({ id: "A-004", kind: "complete", key: ["T-003"], value: "T-003 final verification" });
	});
});
