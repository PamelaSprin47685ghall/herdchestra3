import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/index.mjs";
import { BoardStation } from "../../src/station/board-station.mjs";
import {
	applyUsageSample,
	charEstimate,
	estimateOccupancy,
	normalizeUsage,
	summarizeContextUsage,
} from "../../src/station/domain/context-usage.mjs";
import { DEFAULT_LIMITS, normalizeLimits } from "../../src/station/domain/card-fsm.mjs";
import { buildStewardSystemPrompt, buildWorkerPrompt } from "../../src/station/domain/prompts.mjs";
import { createPersistTicket } from "../../src/tickets/persist-ticket.mjs";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const card = (title) => ({ title, mission: "m", guards: ["g"], checks: ["c"], review: false });

describe("persist ticket revision fence", () => {
	function setup(failures) {
		let rev = 1;
		const calls = [];
		const errors = [];
		const station = { revision: () => rev, serializedBoard: () => ({ rev }) };
		let gate = null;
		const host = {
			storage: {
				async saveBoard(_s, { revision }) {
					calls.push(revision);
					if (gate) await gate;
					if (failures.has(calls.length)) throw new Error("disk");
				},
			},
			report: { record: (...a) => errors.push(a) },
		};
		const persist = createPersistTicket({ host, getStation: () => station });
		return { persist, calls, errors, setRev: (r) => (rev = r), setGate: (g) => (gate = g) };
	}

	test("failing save with newer rev in flight does not spin and next trigger writes rev 2", async () => {
		const t = setup(new Set([1]));
		let release;
		t.setGate(new Promise((r) => (release = r)));
		t.persist(1);
		await tick();
		t.setRev(2);
		t.persist(2);
		release();
		await tick(10);
		expect(t.calls).toEqual([1]);
		expect(t.errors.length).toBe(1);
		t.setGate(null);
		t.persist(2);
		await tick(10);
		expect(t.calls).toEqual([1, 2]);
		t.persist(2);
		await tick(10);
		expect(t.calls).toEqual([1, 2]);
	});

	test("rev 1 failure with no newer rev is retried by the next persist request", async () => {
		const t = setup(new Set([1]));
		t.persist(1);
		await tick(10);
		expect(t.calls).toEqual([1]);
		t.persist(1);
		await tick(10);
		expect(t.calls).toEqual([1, 1]);
		t.persist(1);
		await tick(10);
		expect(t.calls).toEqual([1, 1]);
	});
});

describe("card execution without a wall-clock limit", () => {
	test("legacy timeout limit is ignored and a delayed card completes", async () => {
		expect(normalizeLimits({ cardTimeoutMs: 1 })).toEqual(DEFAULT_LIMITS);
		let run;
		let resolve;
		const engine = createEngine({
			limits: { cardTimeoutMs: 1, maxConcurrent: 1 },
			coalesceWakeMs: 1000,
			host: { task: { run: (spec) => { run = spec; return new Promise((r) => { resolve = r; }); } } },
		});
		const st = engine.station;
		const id = st.onUserPrompt("go").triageItem.id;
		st.executeTriageApply({ consume: [id], emit: [card("A")] });
		await tick(30);
		expect(run.signal.aborted).toBe(false);
		expect(st.snapshot().cards[0].column).toBe("in-progress");
		resolve({ ok: true, text: "done" });
		await tick(10);
		expect(st.snapshot().cards[0].column).toBe("done");
	});

	test("sizing and patience guidance is steward-only", () => {
		const prompt = buildStewardSystemPrompt();
		expect(prompt).toContain("one fresh context window");
		expect(prompt).toContain("do not complain or cancel merely because it is slow");
		expect(buildWorkerPrompt({ ...card("A"), id: "K-001", scope: [] }, null)).not.toContain("wall-clock kill");
	});
});

describe("context-usage", () => {
	test("normalizes both payload shapes", () => {
		const a = normalizeUsage({ input: 10, output: 5, cacheRead: 3, cacheWrite: 2 });
		const b = normalizeUsage({
			input_tokens: 10,
			output_tokens: 5,
			cache_read_input_tokens: 3,
			cache_creation_input_tokens: 2,
		});
		expect(a.totalInput).toBe(15);
		expect(b).toEqual(a);
		expect(normalizeUsage({})).toBeNull();
	});

	test("empty -> 0; measured + pending without double count; max fallback", () => {
		expect(estimateOccupancy(null)).toBe(0);
		const { card: c } = applyUsageSample(null, null, {
			usage: { input: 1000, output: 200 },
			sentChars: 3000,
			pendingChars: 100,
		});
		expect(c.measured).toBe(1200);
		expect(estimateOccupancy(c)).toBe(1200 + Math.ceil(100 * c.tokensPerChar));
		// pending chars are NOT folded into measured
		expect(c.measured).toBe(1200);
		// charEstimate dominates when transcript is larger than measured says
		expect(estimateOccupancy(c, { chars: 100_000 })).toBe(charEstimate(c, 100_000));
		expect(estimateOccupancy(c, { chars: 10 })).toBe(estimateOccupancy(c));
		expect(charEstimate(c, 0)).toBe(0);
	});

	test("fixed header overhead is separated from density", () => {
		const r = applyUsageSample(null, null, {
			usage: { input: 1000, output: 0 },
			sentChars: 2000,
			header: { tokens: 400 },
		});
		expect(r.card.fixedOverheadTokens).toBe(400);
		const noHeader = applyUsageSample(null, null, { usage: { input: 1000, output: 0 }, sentChars: 2000 });
		expect(noHeader.card.fixedOverheadTokens).toBeCloseTo(1000 - 2000 * noHeader.card.tokensPerChar, 5);
	});

	test("aligned slope clamped to [0.15, 0.8] with 50/50 EMA after first sample", () => {
		const h = "hdr";
		let r = applyUsageSample(null, null, { usage: { input: 1000 }, sentChars: 4000, header: h });
		let d = r.density;
		// first slope: (1400-1000)/(5000-4000)=0.4 -> first sample used as-is
		r = applyUsageSample(r.card, d, { usage: { input: 1400 }, sentChars: 5000, header: h });
		expect(r.density.tokensPerChar).toBeCloseTo(0.4, 6);
		d = r.density;
		// second slope: (1500-1400)/(6000-5000)=0.1 -> clamp 0.15 -> EMA 0.275
		r = applyUsageSample(r.card, d, { usage: { input: 1500 }, sentChars: 6000, header: h });
		expect(r.density.tokensPerChar).toBeCloseTo(0.275, 6);
		d = r.density;
		// third slope: huge -> clamp 0.8 -> EMA 0.5375
		r = applyUsageSample(r.card, d, { usage: { input: 9500 }, sentChars: 7000, header: h });
		expect(r.density.tokensPerChar).toBeCloseTo(0.5375, 6);
		// misaligned header: density unchanged
		const before = r.density.tokensPerChar;
		r = applyUsageSample(r.card, r.density, { usage: { input: 9600 }, sentChars: 8000, header: "other" });
		expect(r.density.tokensPerChar).toBeCloseTo(before, 6);
	});

	test("station: stale epoch usage rejected; summaries expose contextUsage only when present", () => {
		const dispatches = [];
		const station = new BoardStation({
			tickets: {
				runStage: (s) => dispatches.push(s),
				wakeSteward: () => {},
				persistBoard: () => {},
				syncRunHold: () => {},
				publishBoard: () => {},
			},
		});
		const t0 = station.onUserPrompt("x").triageItem.id;
		station.executeTriageApply({ consume: [t0], emit: [card("A")] });
		expect(station.snapshot().contextUsage).toBeUndefined();
		const spec = dispatches[0];
		station.executeCancel({ id: spec.cardId });
		station.reconcileStage(spec.cardId, spec.epoch, spec.stage, {
			ok: true,
			usage: { input: 500, output: 50 },
			contextWindow: 1000,
		});
		expect(station.snapshot().contextUsage).toBeUndefined(); // stale epoch ignored

		station.executeTriageApply({ consume: [station.onUserPrompt("y").triageItem.id], emit: [card("B")] });
		const spec2 = dispatches[1];
		station.reconcileStage(spec2.cardId, spec2.epoch, spec2.stage, {
			ok: true,
			usage: { input_tokens: 500, output_tokens: 50 },
			contextWindow: 1100,
			model: "m1",
		});
		const usage = station.snapshot().contextUsage;
		expect(usage.cardId).toBe(spec2.cardId);
		expect(usage.percent).toBe(50);
		expect(station.boardView().contextUsage.tokens).toBe(550);
		expect(station.cardView(spec2.cardId).card.contextUsage.model).toBe("m1");
		expect(station.cardView(spec.cardId).card.contextUsage).toBeUndefined();
	});
});
