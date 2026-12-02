// CSP invariant & property-based tests for Herdchestra 3 BoardStation and domain FSM.

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { createEngine } from "../../src/index.mjs";
import { BoardStation } from "../../src/station/board-station.mjs";
import { deserializeBoard, serializeBoard } from "../../src/station/domain/board-codec.mjs";
import {
	ALL_CARD_COLUMNS,
	applyTriageFlatMap,
	applyVerdict,
	beginUserTurn,
	createInitialBoardState,
	finishDevOps,
	resurrectCard,
} from "../../src/station/domain/card-fsm.mjs";
import { isUsageLimitError } from "../../src/station/domain/usage-limit.mjs";

function makeCardInput(overrides = {}) {
	return {
		title: "Implement feature slice",
		mission: "Deliver cohesive vertical slice preserving user contract",
		guards: [
			"IF localized -> finish directly",
			"IF side issue -> kanban_propose and continue",
		],
		checks: [
			"Run real boundary input and verify exact error contract",
		],
		scope: ["src/feature.mjs"],
		review: true,
		...overrides,
	};
}

function createHarness({ limits = {}, interactive = true } = {}) {
	let now = 1_000_000;
	const dispatches = [];
	const wakes = [];
	const persists = [];
	const runHolds = [];
	const publishes = [];

	const station = new BoardStation({
		limits,
		clock: () => {
			now += 10;
			return now;
		},
		isInteractive: () => interactive,
		tickets: {
			runStage: (spec) => dispatches.push(spec),
			wakeSteward: (plan) => wakes.push(plan),
			persistBoard: (rev) => persists.push(rev),
			syncRunHold: (active) => runHolds.push(active),
			publishBoard: (snap) => publishes.push(snap),
		},
	});

	return {
		station,
		dispatches,
		wakes,
		persists,
		runHolds,
		publishes,
		latestDispatch(cardId) {
			for (let i = dispatches.length - 1; i >= 0; i -= 1) {
				if (dispatches[i].cardId === cardId) return dispatches[i];
			}
			return null;
		},
	};
}

describe("Steward flatMap atomicity & well-founded variants", () => {
	test("kanban_triage_apply rejects the entire batch when any consume ID is invalid or both consume and emit are empty", () => {
		fc.assert(
			fc.property(
				fc.array(fc.string({ minLength: 1, maxLength: 20 }), { minLength: 1, maxLength: 5 }),
				fc.string({ minLength: 1, maxLength: 12 }),
				(titles, bogusId) => {
					const h = createHarness();
					expect(h.station.executeTriageApply({ consume: [], emit: [] }).ok).toBe(false);
					const seed = h.station.executeTriageApply({ emit: [makeCardInput()] }).emitted[0].id;
					const spec = h.latestDispatch(seed);
					const prop = h.station.executePropose(spec.cardId, spec.epoch, {
						items: titles.map((t) => ({ title: t.trim() || "side", body: "details" })),
					});
					const validIds = prop.triageIds;
					const missingId = validIds.includes(bogusId) ? "T-999999" : bogusId;
					const before = h.station.snapshot();
					const dispatchesBefore = h.dispatches.length;
					const res = h.station.executeTriageApply({
						consume: [validIds[0], missingId],
						emit: [makeCardInput()],
					});
					expect(res.ok).toBe(false);
					expect(h.station.snapshot()).toEqual(before);
					expect(h.dispatches.length).toBe(dispatchesBefore);
				},
			),
			{ numRuns: 50 },
		);
	});

	test("well-founded variant (maxCards, maxGen) strictly bounds emission and always permits emit: []", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 3 }),
				fc.integer({ min: 1, max: 6 }),
				(maxGen, maxCards) => {
					const h = createHarness({ limits: { maxGen, maxCards, maxConcurrent: 4 } });
					h.station.onUserPrompt();
					let tId = null;
					let totalEmitted = 0;

					for (let step = 0; step <= maxGen + 2; step += 1) {
						const emitRes = h.station.executeTriageApply({
							...(tId ? { consume: [tId] } : {}),
							emit: [makeCardInput({ review: false, title: `Step ${step}` })],
						});
						const shouldSucceed = step <= maxGen && totalEmitted + 1 <= maxCards;
						expect(emitRes.ok).toBe(shouldSucceed);

						if (!shouldSucceed) {
							// Exceeding maxGen or maxCards MUST fail closed yet still allow emit: [] to converge.
							const ack = h.station.executeTriageApply({
								consume: [tId],
								emit: [],
								note: "Converge at limit",
							});
							expect(ack.ok).toBe(true);
							expect(h.station.isActive()).toBe(false);
							return;
						}

						totalEmitted += 1;
						const cardId = emitRes.emitted[0].id;
						const spec = h.latestDispatch(cardId);
						expect(spec).not.toBeNull();
						const fin = h.station.executeFinish(cardId, spec.epoch, {
							status: "done",
							report: `Completed step ${step}`,
						});
						expect(fin.ok).toBe(true);
						expect(fin.triageItem).not.toBeNull();
						h.station.reconcileStage(cardId, spec.epoch, "devops", { ok: true, text: "done" });
						tId = fin.triageItem.id;
					}
				},
			),
			{ numRuns: 40 },
		);
	});
});

describe("CSP D1 Unique Terminal Emission & D7 Revision Bound", () => {
	test("review:true emits no triage until entry into a report-producing terminal column", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 3 }),
				fc.constantFrom("APPROVE", "REVISE_EXHAUST", "ESCALATE", "YIELD"),
				(maxRevisions, scenario) => {
					const h = createHarness({ limits: { maxRevisions, maxConcurrent: 2 } });
					h.station.onUserPrompt();
					const apply = h.station.executeTriageApply({
						emit: [makeCardInput({ review: true })],
					});
					const cardId = apply.emitted[0].id;

					if (scenario === "YIELD") {
						const wSpec = h.latestDispatch(cardId);
						const fin = h.station.executeFinish(cardId, wSpec.epoch, {
							status: "yield",
							report: "Blocked on requirement contradiction",
						});
						expect(fin.ok).toBe(true);
						expect(fin.card.column).toBe("yielded");
						expect(fin.triageItem.kind).toBe("blocker");
						expect(h.station.snapshot().triage.map(({ id }) => id)).toEqual([fin.triageItem.id]);
						h.station.reconcileStage(cardId, wSpec.epoch, "devops", { ok: true });
						return;
					}

					const revisionsToRun = scenario === "REVISE_EXHAUST" ? maxRevisions : Math.min(1, maxRevisions);
					for (let rev = 0; rev <= revisionsToRun; rev += 1) {
						const wSpec = h.latestDispatch(cardId);
						expect(wSpec.stage).toBe("devops");
						const fin = h.station.executeFinish(cardId, wSpec.epoch, {
							status: "done",
							report: `Attempt ${rev}`,
						});
						expect(fin.ok).toBe(true);
						expect(fin.card.column).toBe("in-review");
						// D1: ZERO triage emitted before verification completes!
						expect(fin.triageItem).toBeNull();
						expect(h.station.snapshot().triage.length).toBe(0);

						h.station.reconcileStage(cardId, wSpec.epoch, "devops", { ok: true });

						const vSpec = h.latestDispatch(cardId);
						expect(vSpec.stage).toBe("qa");
						const decision =
							rev < revisionsToRun
								? "REVISE"
								: scenario === "APPROVE"
									? "APPROVE"
									: scenario === "ESCALATE"
										? "ESCALATE"
										: "REVISE";
						const verdict = h.station.executeVerdict(cardId, vSpec.epoch, {
							decision,
							report: `Verdict ${decision} on rev ${rev}`,
						});
						expect(verdict.ok).toBe(true);
						h.station.reconcileStage(cardId, vSpec.epoch, "qa", { ok: true });

						const terminal = rev === revisionsToRun;
						expect(Boolean(verdict.triageItem)).toBe(terminal);
						expect(h.station.snapshot().triage.map(({ id }) => id)).toEqual(terminal ? [verdict.triageItem.id] : []);
					}

					const finalCard = h.station.cardView(cardId).card;
					if (scenario === "APPROVE") expect(finalCard.column).toBe("done");
					else expect(finalCard.column).toBe("blocked");
				},
			),
			{ numRuns: 40 },
		);
	});
});

describe("Resurrection", () => {
	test("requeues every source column without changing history and fences departed epochs", () => {
		fc.assert(fc.property(fc.nat(), fc.string(), (epoch, report) => {
			const initial = beginUserTurn(createInitialBoardState()).nextState;
			const state = applyTriageFlatMap(initial, { emit: [makeCardInput()], now: 100 }).nextState;
			expect(state.cards[0].createdAt).toBe(100);
			for (const column of ALL_CARD_COLUMNS) {
				const card = { ...state.cards[0], column, epoch, report, devopsReport: report, lastFeedback: report, startedAt: 1, finishedAt: column === "todo" ? null : 10, contextUsage: { tokens: 200 }, devopsSessionRef: { agentId: "saved" } };
				const source = { ...state, cards: [card], steward: { ...state.steward, awaitingUser: true, wakeNudgeStreak: 1 } };
				const res = resurrectCard(source, { id: card.id, reason: "continue", now: 200 });
				if (column !== "todo") expect(res.card.updatedAt).toBe(200);
				expect(res.card).toMatchObject({ column: "todo", epoch: epoch + Number(column !== "todo"), report, devopsReport: report, lastFeedback: report, startedAt: 1, finishedAt: null, contextUsage: card.contextUsage, devopsSessionRef: card.devopsSessionRef });
				expect(res.nextState.triage).toEqual(source.triage);
				expect(res.nextState.steward).toMatchObject({ awaitingUser: false, wakeNudgeStreak: 0 });
				if (column === "todo") expect(resurrectCard(source, { id: card.id, reason: "continue", hasSlot: true, now: 200 }).card.epoch).toBe(epoch + 1);
				expect(res.nextState.resurrectionsThisTurn).toBe(1);
			}
		}));
	});

	test("D1 counts one terminal emission per entry, with a bounded number of reentries", () => {
		fc.assert(fc.property(fc.integer({ min: 0, max: 6 }), fc.array(fc.constantFrom("done", "yield"), { minLength: 7, maxLength: 7 }), (budget, outcomes) => {
			const { station, dispatches } = createHarness({ limits: { maxResurrections: budget } });
			station.onUserPrompt();
			const id = station.executeTriageApply({ emit: [makeCardInput({ review: false })] }).emitted[0].id;
			for (let entry = 0; entry <= budget; entry++) {
				const { epoch } = dispatches.at(-1);
				const result = station.executeFinish(id, epoch, { status: outcomes[entry], report: `entry ${entry}` });
				expect(result.triageItem.fromCardId).toBe(id);
				station.reconcileStage(id, epoch, "devops", { ok: true });
				expect(station.executeFinish(id, epoch, { status: "done", report: "stale" }).code).toBe("CARD_STALE");
				expect(station.snapshot().triage.filter((item) => item.fromCardId === id)).toHaveLength(entry + 1);
				const before = station.serializedBoard();
				const res = station.executeResurrect({ id, reason: "next" });
				if (entry < budget) expect(res.card.epoch).toBe(result.card.epoch + 1);
				else {
					expect(res.code).toBe("RESURRECTION_LIMIT_EXCEEDED");
					expect(station.serializedBoard()).toBe(before);
				}
			}
			station.onUserPrompt();
			expect(station.executeResurrect({ id, reason: "new turn" }).ok).toBe(budget > 0);
		}));
	});
});

describe("CSP D2 Priority Scheduler (QA > DEVOPS) & maxConcurrent Cap", () => {
	test("never exceeds maxConcurrent and always dispatches in-review before todo", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 4 }),
				fc.integer({ min: 2, max: 8 }),
				(maxConcurrent, cardCount) => {
					const h = createHarness({ limits: { maxConcurrent, maxCards: 32 } });
					h.station.onUserPrompt();
					const emit = Array.from({ length: cardCount }, (_, i) =>
						makeCardInput({ title: `Card ${i}`, review: true }),
					);
					const res = h.station.executeTriageApply({ emit });
					expect(res.ok).toBe(true);
					expect(h.station.runningCount()).toBe(Math.min(maxConcurrent, cardCount));

					// Finish one active devops -> enters in-review; when its slot settles,
					// QA MUST be selected ahead of any remaining todo cards.
					const first = h.dispatches[0];
					const fin = h.station.executeFinish(first.cardId, first.epoch, {
						status: "done",
						report: "ready for review",
					});
					expect(fin.ok).toBe(true);
					const beforeCount = h.dispatches.length;
					h.station.reconcileStage(first.cardId, first.epoch, "devops", { ok: true });

					expect(h.station.runningCount()).toBeLessThanOrEqual(maxConcurrent);
					const nextDispatch = h.dispatches[beforeCount];
					expect(nextDispatch.stage).toBe("qa");
					expect(nextDispatch.cardId).toBe(first.cardId);
				},
			),
			{ numRuns: 30 },
		);
	});
});

describe("CSP D8 Zero Lost Wakeup & Bounded Nudges", () => {
	test("triage arriving during ACTIVE Steward turn always triggers wake on onStewardEnd", () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 5 }), (burstSize) => {
				const h = createHarness({ interactive: false });
				h.station.onUserPrompt();
				h.station.onStewardStart();
				const applied = h.station.executeTriageApply({
					emit: [makeCardInput({ review: true })],
				});
				const cardId = applied.emitted[0].id;
				const spec = h.latestDispatch(cardId);

				// While Steward is STILL ACTIVE, devops fires side-triage proposals.
				for (let i = 0; i < burstSize; i += 1) {
					const prop = h.station.executePropose(cardId, spec.epoch, {
						items: [{ title: `Side ${i}`, body: `Details ${i}` }],
					});
					expect(prop.ok).toBe(true);
				}
				// Must NOT interrupt active Steward mid-turn.
				expect(h.wakes.length).toBe(0);

				// The instant Steward finishes turn, station atomically schedules a wake.
				const endRes = h.station.onStewardEnd({ askedUser: false });
				expect(endRes.woke).toBe(true);
				expect(h.wakes.length).toBe(1);

				const claimed = h.station.claimWakeBatch(h.wakes[0].wakeEpoch);
				expect(claimed.claimed).toBe(true);
				expect(claimed.items.length).toBe(burstSize);
			}),
			{ numRuns: 30 },
		);
	});

	test("unattended Steward nudges are strictly bounded by maxNudges and release runHold", () => {
		const h = createHarness({ interactive: false, limits: { maxNudges: 2 } });
		h.station.onUserPrompt();
		const cardId = h.station.executeTriageApply({ emit: [makeCardInput({ review: false })] }).emitted[0].id;
		const spec = h.latestDispatch(cardId);
		h.station.executeFinish(cardId, spec.epoch, { status: "done", report: "Finished" });
		h.station.reconcileStage(cardId, spec.epoch, "devops", { ok: true });
		// Initial wake presents the terminal report triage.
		h.station.claimWakeBatch(h.wakes[0].wakeEpoch);
		h.station.onStewardStart();

		// Steward ignores the presented triage and ends turn 3 times.
		const end1 = h.station.onStewardEnd({ askedUser: false });
		expect(end1.woke).toBe(true);
		expect(end1.nudge).toBe(true);
		h.station.claimWakeBatch(h.wakes[1].wakeEpoch, { nudge: true });
		h.station.onStewardStart();

		const end2 = h.station.onStewardEnd({ askedUser: false });
		expect(end2.woke).toBe(true);
		expect(end2.nudge).toBe(true);
		h.station.claimWakeBatch(h.wakes[2].wakeEpoch, { nudge: true });
		h.station.onStewardStart();

		const end3 = h.station.onStewardEnd({ askedUser: false });
		expect(end3.woke).toBe(false);
		expect(h.station.shouldHoldRun()).toBe(false);
	});

	test("wake failure rolls back presented flags so no triage item is ever dropped", () => {
		const h = createHarness({ interactive: true });
		h.station.onUserPrompt();
		const cardId = h.station.executeTriageApply({
			emit: [makeCardInput({ review: false })],
		}).emitted[0].id;
		const spec = h.latestDispatch(cardId);
		h.station.executePropose(cardId, spec.epoch, {
			items: [{ title: "Bug", body: "Found bug" }],
		});
		expect(h.wakes.length).toBe(1);
		const wakeEpoch = h.wakes[0].wakeEpoch;
		const claimed = h.station.claimWakeBatch(wakeEpoch);
		expect(claimed.claimed).toBe(true);
		expect(h.station.snapshot().triage[0].presented).toBe(true);

		h.station.reconcileWakeFailure(wakeEpoch, claimed.itemIds);
		expect(h.station.snapshot().triage[0].presented).toBe(false);
		expect(h.station.snapshot().steward.state).toBe("IDLE");
	});
});

describe("CSP D9 Epoch Fence, Cancel, Hard Stop, and Fan-in without DAG edges", () => {
	test("epoch fence blocks stale devops/qa calls after cancel or hard stop", () => {
		const h = createHarness();
		h.station.onUserPrompt();
		const cardId = h.station.executeTriageApply({
			emit: [makeCardInput({ review: true })],
		}).emitted[0].id;
		const spec = h.latestDispatch(cardId);

		const cancelRes = h.station.executeCancel({ id: cardId, reason: "No longer needed" });
		expect(cancelRes.ok).toBe(true);
		expect(spec.signal.aborted).toBe(true);

		// Late stale calls from the cancelled task MUST be rejected.
		expect(
			h.station.executePropose(cardId, spec.epoch, {
				items: [{ title: "Zombie", body: "Should fail" }],
			}).code,
		).toBe("CARD_STALE");
		expect(
			h.station.executeFinish(cardId, spec.epoch, {
				status: "done",
				report: "Zombie finish",
			}).code,
		).toBe("CARD_STALE");

		// Reconcile frees slot without re-opening the cancelled card.
		h.station.reconcileStage(cardId, spec.epoch, "devops", { ok: false, aborted: true });
		expect(h.station.runningCount()).toBe(0);
		expect(h.station.cardView(cardId).card.column).toBe("cancelled");
	});

	test("manual fan-in (A, B -> C) and side-triage dismiss work cleanly via pure flatMap", async () => {
		const wakes = [];
		const activeTasks = new Map();
		const engine = createEngine({
			coalesceWakeMs: 0,
			host: {
				session: {
					roleOf: (ctx) => ctx,
					isInteractive: () => false,
				},
				task: {
					run: (spec) =>
						new Promise((resolve) => {
							activeTasks.set(spec.cardId, { spec, resolve });
						}),
				},
				steward: {
					wake: async (prompt, meta) => {
						wakes.push({ prompt, meta });
						return { ok: true };
					},
				},
			},
		});

		const tool = (name) => engine.tools.find((t) => t.name === name);
		const stewardCtx = { role: "steward", cardId: null, epoch: null };

		// 1. User request enters directly (no redundant user triage).
		engine.station.onUserPrompt();
		engine.station.onStewardStart();
		expect(engine.station.shouldHoldRun()).toBe(false);

		// 2. Steward emits [A, B]
		const applyAB = await tool("kanban_triage_apply").execute("c1", {
			emit: [
				makeCardInput({ title: "Card A", review: false }),
				makeCardInput({ title: "Card B", review: false }),
			],
		}, undefined, undefined, stewardCtx);
		expect(applyAB.isError).toBeUndefined();
		expect(engine.station.shouldHoldRun()).toBe(true);
		engine.station.onStewardEnd();

		const [cardA, cardB] = applyAB.details.emitted;
		expect(activeTasks.has(cardA.id)).toBe(true);
		expect(activeTasks.has(cardB.id)).toBe(true);

		// 3. A proposes a "much ado about nothing" side item and finishes
		const runA = activeTasks.get(cardA.id);
		const devopsACtx = { role: "devops", cardId: cardA.id, epoch: runA.spec.epoch };
		const propA = await tool("kanban_propose").execute("c2", {
			items: [{ title: "Minor typo in comment", body: "Cosmetic only" }],
		}, undefined, undefined, devopsACtx);
		expect(propA.isError).toBeUndefined();

		const finA = await tool("kanban_finish").execute("c3", {
			status: "done",
			report: "A complete: exported foo()",
		}, undefined, undefined, devopsACtx);
		expect(finA.details.stopLoop).toBe(true);
		runA.resolve({ ok: true, text: "done" });
		await Bun.sleep(10);

		// Steward wakes, dismisses typo + acknowledges A with emit: [] while B still runs
		expect(wakes.length).toBeGreaterThanOrEqual(1);
		engine.station.onStewardStart();
		const triageIdsNow = engine.station.snapshot().triage.map((t) => t.id);
		expect(triageIdsNow.length).toBe(2);
		const ackA = await tool("kanban_triage_apply").execute("c4", {
			consume: triageIdsNow,
			emit: [],
			note: "Dismiss cosmetic typo; A noted while waiting for B",
		}, undefined, undefined, stewardCtx);
		expect(ackA.isError).toBeUndefined();
		engine.station.onStewardEnd();
		expect(engine.station.shouldHoldRun()).toBe(true);

		// 4. B finishes -> Steward emits C manually with both A & B conclusions
		const runB = activeTasks.get(cardB.id);
		const devopsBCtx = { role: "devops", cardId: cardB.id, epoch: runB.spec.epoch };
		await tool("kanban_finish").execute("c5", {
			status: "done",
			report: "B complete: exported bar()",
		}, undefined, undefined, devopsBCtx);
		runB.resolve({ ok: true, text: "done" });
		await Bun.sleep(10);

		engine.station.onStewardStart();
		const tB = engine.station.snapshot().triage.map((t) => t.id);
		const emitC = await tool("kanban_triage_apply").execute("c6", {
			consume: tB,
			emit: [makeCardInput({ title: "Card C Integration", review: false })],
		}, undefined, undefined, stewardCtx);
		engine.station.onStewardEnd();

		const cardC = emitC.details.emitted[0];
		const runC = activeTasks.get(cardC.id);
		await tool("kanban_finish").execute("c7", {
			status: "done",
			report: "C integrated A+B successfully",
		}, undefined, undefined, { role: "devops", cardId: cardC.id, epoch: runC.spec.epoch });
		runC.resolve({ ok: true, text: "done" });
		await Bun.sleep(10);

		// 5. Steward consumes final C report with emit: [] -> board goes quiet & runHold releases!
		engine.station.onStewardStart();
		const tC = engine.station.snapshot().triage.map((t) => t.id);
		await tool("kanban_triage_apply").execute("c8", {
			consume: tC,
			emit: [],
			note: "Deliver final answer to user",
		}, undefined, undefined, stewardCtx);
		engine.station.onStewardEnd();

		expect(engine.station.isActive()).toBe(false);
		expect(engine.station.shouldHoldRun()).toBe(false);
	});
});

describe("Crash recovery & usage-limit circuit breaker", () => {
	test("roundtrip serialize/deserialize recovers unpaused active cards to yielded without auto-dispatch or auto-wake before user speaks", () => {
		const h = createHarness({ limits: { maxConcurrent: 3 } });
		h.station.onUserPrompt();
		const res = h.station.executeTriageApply({
			emit: [
				makeCardInput({ title: "Card 1", review: true }),
				makeCardInput({ title: "Card 2", review: true }),
			],
		});
		const [c1, c2] = res.emitted;
		const s1 = h.latestDispatch(c1.id);
		const s2 = h.latestDispatch(c2.id);

		// Move c1 to in-review (with feedback from a prior revise), leave c2 in-progress, add presented side triage.
		h.station.executeFinish(c1.id, s1.epoch, { status: "done", report: "w1" });
		h.station.reconcileStage(c1.id, s1.epoch, "devops", { ok: true });
		const v1 = h.latestDispatch(c1.id);
		h.station.executeVerdict(c1.id, v1.epoch, { decision: "REVISE", report: "Fix edge case X" });
		h.station.reconcileStage(c1.id, v1.epoch, "qa", { ok: true });
		const s1b = h.latestDispatch(c1.id);
		h.station.executeFinish(c1.id, s1b.epoch, { status: "done", report: "w1 fixed" });
		h.station.reconcileStage(c1.id, s1b.epoch, "devops", { ok: true });
		// Now c1 is in-review (revisions=1, lastFeedback="Fix edge case X"), c2 is in-progress.
		h.station.executePropose(c2.id, s2.epoch, { items: [{ title: "Side", body: "Needs review" }] });
		h.station.claimWakeBatch(h.wakes[0].wakeEpoch);

		const legacy = JSON.parse(h.station.serializedBoard());
		legacy.limits.cardTimeoutMs = 900000;
		const serialized = JSON.stringify(legacy);
		const parsed = deserializeBoard(serialized, { now: 12345 });
		expect(parsed.state.cards.find((card) => card.id === c1.id).updatedAt).toBe(12345);
		expect(parsed.ok).toBe(true);
		expect(parsed.state.limits).not.toHaveProperty("cardTimeoutMs");
		expect(parsed.recoveredCardIds.sort()).toEqual([c1.id, c2.id].sort());

		const restoredC1 = parsed.state.cards.find((c) => c.id === c1.id);
		const restoredC2 = parsed.state.cards.find((c) => c.id === c2.id);
		expect(restoredC1.column).toBe("yielded");
		expect(restoredC1.revisions).toBe(1);
		expect(restoredC1.lastFeedback).toBe("Fix edge case X");
		expect(restoredC2.column).toBe("yielded");
		expect(parsed.state.triage.every((item) => item.presented === true)).toBe(true);

		// Restoring into a fresh station MUST NOT auto-dispatch subagents or auto-wake Steward before user speaks.
		const h2 = createHarness({ limits: { maxConcurrent: 3 } });
		const restored = h2.station.restore(serialized);
		expect(restored.ok).toBe(true);
		expect(restored.dispatched).toEqual([]);
		expect(h2.dispatches).toHaveLength(0);
		expect(h2.wakes).toHaveLength(0);

		// Starting unrelated new work must NOT auto-start the recovered yielded cards.
		h2.station.onUserPrompt();
		const fresh = h2.station.executeTriageApply({ emit: [makeCardInput({ title: "New unrelated task", review: false })] });
		expect(fresh.ok).toBe(true);
		expect(h2.dispatches.map((d) => d.cardId)).toEqual([fresh.emitted[0].id]);

		// Only when Steward explicitly resurrects a recovered card (after user says continue) does it run.
		const resumed = h2.station.executeResurrect({ id: c1.id, reason: "User confirmed continue" });
		expect(resumed.ok).toBe(true);
		expect(h2.dispatches.at(-1).cardId).toBe(c1.id);
	});

	test("usage-limit swallowed sessionError triggers globalPause and returns all in-flight cards to todo", () => {
		const h = createHarness({ limits: { maxConcurrent: 2 } });
		h.station.onUserPrompt();
		const res = h.station.executeTriageApply({
			emit: [makeCardInput({ title: "A" }), makeCardInput({ title: "B" })],
		});
		const [cA, cB] = res.emitted;
		const specA = h.latestDispatch(cA.id);
		const specB = h.latestDispatch(cB.id);

		// A hits a swallowed 429 rate limit left on sessionError.
		h.station.reconcileStage(cA.id, specA.epoch, "devops", {
			ok: false,
			sessionError: "HTTP 429 rate_limit_exceeded",
		});

		const snap = h.station.snapshot();
		expect(snap.globalPause).toBe(true);
		expect(specB.signal.aborted).toBe(true);
		expect(snap.cards.find((c) => c.id === cA.id).column).toBe("todo");
		expect(snap.cards.find((c) => c.id === cB.id).column).toBe("todo");
		expect(snap.triage.some((t) => t.kind === "blocker")).toBe(true);

		// Transient 503/timeout must NOT be classified as usage limit.
		expect(isUsageLimitError("503 Service Unavailable")).toBe(false);
		expect(isUsageLimitError("504 Gateway Timeout")).toBe(false);
		expect(isUsageLimitError("500 Internal Server Error")).toBe(false);
		expect(isUsageLimitError("529 overloaded_error")).toBe(true);
		expect(isUsageLimitError("insufficient_quota")).toBe(true);
	});
});
