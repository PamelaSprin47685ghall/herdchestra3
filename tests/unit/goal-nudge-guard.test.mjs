import { describe, expect, test } from "bun:test";
import { createGoalNudgeGuard, shouldSuppressGoalNudge } from "../../host-omp/src/host/goal-nudge-guard.mjs";

function board(overrides = {}) {
	return { runningCount: 0, enginePaused: false, globalPause: false, counts: { todo: 0, inProgress: 0, inReview: 0, done: 0 }, steward: { state: "IDLE" }, triage: [], ...overrides };
}

describe("goal nudge guard", () => {
	test("suppression matrix", () => {
		for (const state of [board(), board({ counts: { done: 1, yielded: 1, blocked: 1, cancelled: 1 } }), board({ enginePaused: true, counts: { todo: 1 }, triage: [{ presented: false }] }), board({ globalPause: true })]) expect(shouldSuppressGoalNudge(state)).toBe(false);
		for (const state of [board({ counts: { todo: 1 } }), board({ counts: { inProgress: 1 } }), board({ counts: { inReview: 1 } }), board({ runningCount: 1, enginePaused: true }), board({ triage: [{ presented: false }] }), board({ steward: { state: "WAKING" }, triage: [{ presented: true }] })]) expect(shouldSuppressGoalNudge(state)).toBe(true);
	});

	test("scoped binding, two wakes, clean scheduler and restore", async () => {
		class GoalRuntime { buildContinuationPrompt() { return "continuation"; } }
		class AgentSession { constructor(manager) { this.sessionManager = manager; this.goalRuntime = new GoalRuntime(); } getGoalModeState() { return { enabled: true }; } }
		const original = AgentSession.prototype.getGoalModeState;
		const a = new AgentSession({}); const b = new AgentSession({});
		const initial = a.goalRuntime.buildContinuationPrompt;
		let state = board(); const diagnostics = [];
		const dispose = await createGoalNudgeGuard({ ctx: { sessionManager: a.sessionManager }, station: { snapshot: () => state }, report: (...args) => diagnostics.push(args), load: async () => ({ AgentSession, GoalRuntime }) });
		const schedule = (session) => { session.getGoalModeState(); const prompt = session.goalRuntime.buildContinuationPrompt(); return prompt ? { customType: "goal-continuation", prompt } : undefined; };
		expect(schedule(a).prompt).toBe("continuation");
		for (let cycle = 0; cycle < 2; cycle++) {
			state = board({ counts: { todo: 1 } });
			expect(schedule(a)).toBeUndefined(); // neither interactive submission nor RPC loop starts
			expect(schedule(b).prompt).toBe("continuation");
			state = board({ steward: { state: "WAKING" }, triage: [{ presented: true }] });
			expect(schedule(a)).toBeUndefined();
		}
		state = board();
		expect(schedule(a).prompt).toBe("continuation");
		dispose(); dispose();
		expect(a.goalRuntime.buildContinuationPrompt).toBe(initial);
		expect(AgentSession.prototype.getGoalModeState).toBe(original);
		expect(diagnostics).toEqual([]);
	});
	test("interactive and RPC schedulers exit without submission and rearm after wake", async () => {
		let state = board({ counts: { todo: 1 } });
		const goal = { objective: "test", tokenBudget: 10, status: "active", updatedAt: 7 };
		const runtime = { buildContinuationPrompt: () => "goal prompt" };
		const dispose = await createGoalNudgeGuard({ ctx: { session: { goalRuntime: runtime } }, station: { snapshot: () => state }, report: () => { throw new Error("unexpected diagnostic"); } });
		let pendingSubmission = false;
		let rpcCalls = 0;
		const interactive = () => {
			const prompt = runtime.buildContinuationPrompt();
			if (!prompt) return;
			pendingSubmission = true;
		};
		const rpc = () => {
			rpcCalls++;
			const prompt = runtime.buildContinuationPrompt();
			if (!prompt) return false;
			return true;
		};
		interactive();
		expect(pendingSubmission).toBe(false);
		expect(rpc()).toBe(false);
		expect(rpcCalls).toBe(1);
		state = board({ steward: { state: "WAKING" } });
		expect(rpc()).toBe(false);
		state = board(); // wake turn has consumed triage and emitted no cards
		interactive();
		expect(pendingSubmission).toBe(true);
		expect(rpc()).toBe(true);
		expect(goal).toEqual({ objective: "test", tokenBudget: 10, status: "active", updatedAt: 7 });
		dispose();
	});


	test("missing seam reports and does not throw", async () => {
		const errors = [];
		const dispose = await createGoalNudgeGuard({ ctx: {}, station: { snapshot: board }, report: (...args) => errors.push(args), load: async () => ({}) });
		expect(errors[0][0]).toBe("goal-nudge-guard");
		dispose();
	});
});
