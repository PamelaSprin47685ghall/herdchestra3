import { describe, expect, test } from "bun:test";
import { createGoalNudgeGuard, shouldSuppressGoalNudge } from "../../host-omp/src/host/goal-nudge-guard.mjs";

function board(overrides = {}) {
	return {
		runningCount: 0,
		enginePaused: false,
		globalPause: false,
		counts: { workersQueued: 0, workersRunning: 0, todosDone: 0 },
		steward: { state: "IDLE" },
		assumptions: [],
		...overrides,
	};
}

describe("goal nudge guard", () => {
	test("suppression matrix", () => {
		for (const state of [
			board(),
			board({ counts: { todosDone: 2 } }),
			board({ enginePaused: true, counts: { workersQueued: 1 }, assumptions: [{ presented: false }] }),
			board({ globalPause: true }),
		]) {
			expect(shouldSuppressGoalNudge(state)).toBe(false);
		}
		for (const state of [
			board({ counts: { workersQueued: 1 } }),
			board({ counts: { workersRunning: 1 } }),
			board({ workers: [{ status: "queued", self: false, model: "external" }] }),
			board({ workers: [{ status: "running", self: false, model: "external" }] }),
			board({ runningCount: 1, enginePaused: true }),
			board({ assumptions: [{ presented: false }] }),
			board({ steward: { state: "WAKING" }, assumptions: [{ presented: true }] }),
		]) {
			expect(shouldSuppressGoalNudge(state)).toBe(true);
		}
	});

	test("scoped binding, external dispatch suppression, quiet continuation and restore", async () => {
		class GoalRuntime {
			buildContinuationPrompt() {
				return "continuation";
			}
		}
		class AgentSession {
			constructor(manager) {
				this.sessionManager = manager;
				this.goalRuntime = new GoalRuntime();
			}
			getGoalModeState() {
				return { enabled: true };
			}
		}
		const original = AgentSession.prototype.getGoalModeState;
		const a = new AgentSession({});
		const b = new AgentSession({});
		const initial = a.goalRuntime.buildContinuationPrompt;
		let state = board();
		const diagnostics = [];
		const dispose = await createGoalNudgeGuard({
			ctx: { sessionManager: a.sessionManager },
			station: { snapshot: () => state },
			report: (...args) => diagnostics.push(args),
			load: async () => ({ AgentSession, GoalRuntime }),
		});
		const schedule = (session) => {
			session.getGoalModeState();
			const prompt = session.goalRuntime.buildContinuationPrompt();
			return prompt ? { customType: "goal-continuation", prompt } : undefined;
		};
		expect(schedule(a).prompt).toBe("continuation");
		state = board({ workers: [{ status: "running", self: false, model: "external" }] });
		expect(schedule(a)).toBeUndefined();
		expect(schedule(b).prompt).toBe("continuation");
		state = board({ steward: { state: "WAKING" }, assumptions: [{ presented: true }] });
		expect(schedule(a)).toBeUndefined();
		state = board();
		expect(schedule(a).prompt).toBe("continuation");
		dispose();
		dispose();
		expect(a.goalRuntime.buildContinuationPrompt).toBe(initial);
		expect(AgentSession.prototype.getGoalModeState).toBe(original);
		expect(diagnostics).toEqual([]);
	});

	test("missing seam reports and does not throw", async () => {
		const errors = [];
		const dispose = await createGoalNudgeGuard({
			ctx: {},
			report: (...args) => errors.push(args),
			load: async () => ({}),
		});
		expect(errors[0][0]).toBe("goal-nudge-guard");
		dispose();
	});
});
