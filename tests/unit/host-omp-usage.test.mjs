import { describe, expect, test } from "bun:test";
import {
	accumulateUsage,
	cacheRate,
	persistTaskUsage,
	readBranchUsage,
	kFormat,
	messageUsage,
	totalUsage,
	usageCost,
	usageLine,
	usageSnapshot,
} from "../../host-omp/src/host/usage.mjs";
import { createStatusWidget } from "../../host-omp/src/host/status-widget.mjs";
import { clearSessionQueues } from "../../host-omp/src/host/queue-clear.mjs";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

describe("usage helpers", () => {
	test("Anthropic and OMP payload shapes normalize identically", () => {
		const a = usageSnapshot({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 });
		const b = usageSnapshot({ input: 100, output: 20, cacheRead: 300, cacheWrite: 50 });
		expect(a).toEqual({ input: 100, output: 20, cacheRead: 300, cacheWrite: 50, cost: 0 });
		expect(b).toEqual(a);
	});

	test("cost: numeric, object total, component fallback, absent", () => {
		expect(usageCost({ cost: 0.5 })).toBe(0.5);
		expect(usageCost({ cost: { total: 1.25, input: 9 } })).toBe(1.25);
		expect(usageCost({ cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4 } })).toBeCloseTo(1.0);
		expect(usageCost({})).toBe(0);
		expect(usageCost({ cost: { total: "junk" } })).toBe(0);
	});

	test("cache rate, kFormat, accumulate, line", () => {
		const s = { input: 100, cacheRead: 300, cacheWrite: 100, output: 2000, cost: 0.1234 };
		expect(cacheRate(s)).toBe(60);
		expect(cacheRate({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 })).toBe(0);
		expect(kFormat(12345)).toBe("12.3k");
		const t = totalUsage([s, s]);
		expect(t.input).toBe(200);
		expect(accumulateUsage({ ...t }, s).output).toBe(6000);
		const line = usageLine(s, t);
		expect(line).toBe("Δ: 0.5k × 60.0% → 2.0k [¥𝟬.𝟭𝟮𝟯]; Σ: 1.0k × 60.0% → 4.0k [¥𝟬.𝟮𝟰𝟳];");
	});

	test("only assistant message usage counts", () => {
		expect(messageUsage({ role: "user", usage: { input: 5 } })).toBeUndefined();
		expect(messageUsage({ role: "assistant", usage: { input: 5 } })).toEqual({ input: 5 });
	});

	test("fresh and resumed turns on the same agent accumulate exactly once", async () => {
		const entries = [{ type: "message", message: { role: "assistant", usage: { input: 10 } } }];
		const manager = {
			getSessionId: () => "root",
			getLeafId: () => "leaf",
			getBranch: () => entries,
			appendModelUsage(payload) { entries.push({ type: "model_usage", ...payload }); return "entry"; },
		};
		const owner = { manager, sessionId: "root" };
		await persistTaskUsage(owner, "K-1-devops", { input: 100, cacheRead: 30, output: 4, cost: { total: 0.1 } });
		await persistTaskUsage(owner, "K-1-devops", { input: 13, cacheWrite: 5, output: 2 });
		const restored = readBranchUsage({ getBranch: () => structuredClone(entries) });
		expect(restored).toEqual({
			total: { input: 123, output: 6, cacheRead: 30, cacheWrite: 5, cost: 0.1 },
			last: { input: 13, output: 2, cacheRead: 0, cacheWrite: 5, cost: 0 },
		});
	});
});

describe("status widget", () => {
	function ui() {
		const calls = [];
		const ctx = { calls, hasUI: true, ui: { setWidget(_key, lines) { calls.push(lines?.join("\n")); } } };
		const widget = createStatusWidget();
		return { ctx, widget, calls };
	}

	test("identical rendered line skips redraw", async () => {
		const { ctx, widget, calls } = ui();
		await widget.attach(ctx);
		const snap = { counts: { triage: 0, todo: 0, inProgress: 0, inReview: 0, done: 0, blocked: 0 } };
		widget.update(snap);
		widget.update(snap);
		widget.updateUsage({ total: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 }, extraTokens: 0 });
		widget.updateUsage({ total: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 }, extraTokens: 0 });
		expect(calls).toHaveLength(3);
		expect(calls[2]).toContain("Kanban:");
		expect(calls[2]).toContain("Σ:");
		expect(calls[2]).toContain("\n");
	});

	test("usage repaints through the attached UI ctx; tokens-only works without cost", async () => {
		const { ctx, widget, calls } = ui();
		await widget.attach({ hasUI: false });
		await widget.attach(ctx);
		widget.updateUsage({ total: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 }, extraTokens: 2500 });
		expect(calls.at(-1)).toContain("Δ: 0.0k × 0.0% → 0.0k [¥𝟬.𝟬𝟬𝟬]");
	});
});

describe("queue clear", () => {
	test("strict agent -> session order and graceful no-op", () => {
		const order = [];
		const session = { clearQueue: () => order.push("session"), agent: { clearAllQueues: () => order.push("agent") } };
		expect(clearSessionQueues(session)).toEqual(["agent", "session"]);
		expect(order).toEqual(["agent", "session"]);
		expect(clearSessionQueues(null)).toEqual([]);
		expect(clearSessionQueues({})).toEqual([]);
	});
});

describe("task runner forwarding", () => {
	function runner(result, onUsage) {
		let binding;
		const registry = { bindAgent(_id, next) { binding = next; }, unbindAgent() {} };
		return createTaskRunner({
			pi: {},
			registry,
			getRootContext: () => null,
			runSubprocessOverride: async (opts) => {
				opts.onProgress({ tokens: 1234 });
				binding.onTerminal();
				return { exitCode: 0, output: "ok", ...result };
			},
			onUsage,
		});
	}
	const spec = { id: "a1", role: "devops", cardId: "K-1", epoch: 1, stage: "devops", label: "t", prompt: "p" };

	test("forwards usage/model/contextWindow when exposed and clears queues via result handles", async () => {
		const events = [];
		const order = [];
		const r = await runner(
			{
				aborted: true,
				usage: { input: 5 },
				model: "p/m",
				contextWindow: 200000,
				session: { clearQueue: () => order.push("session"), agent: { clearAllQueues: () => order.push("agent") } },
			},
			(e) => events.push(e),
		).run(spec);
		expect(r.usage).toEqual({ input: 5 });
		expect(r.model).toBe("p/m");
		expect(r.contextWindow).toBe(200000);
		expect(order).toEqual(["agent", "session"]);
		expect(events.map((event) => event.usage)).toEqual([{ input: 5 }]);
	});

	test("maps resolvedModel (real OMP) or model, and never forwards timeoutMs", async () => {
		const seen = [];
		let binding;
		const make = (result) =>
			createTaskRunner({
				pi: {},
				registry: { bindAgent(_id, next) { binding = next; }, unbindAgent() {} },
				getRootContext: () => null,
				runSubprocessOverride: async (opts) => {
					seen.push(opts);
					binding.onTerminal();
					return { exitCode: 0, output: "ok", ...result };
				},
			});
		expect((await make({ resolvedModel: "p/m" }).run(spec)).model).toBe("p/m");
		expect((await make({ model: "p/m" }).run(spec)).model).toBe("p/m");
		await make({}).run({ ...spec, timeoutMs: 5000 });
		for (const opts of seen) expect("timeoutMs" in opts).toBe(false);
	});

	test("never fabricates absent fields", async () => {
		const r = await runner({}, () => {}).run(spec);
		expect("usage" in r).toBe(false);
		expect("model" in r).toBe(false);
		expect("contextWindow" in r).toBe(false);
	});
});
