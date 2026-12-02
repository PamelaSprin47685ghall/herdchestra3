import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goalFinishError } from "../../host-omp/src/host/goal-finish-gate.mjs";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

function goalRuntime() {
	let objective;
	let status;
	return {
		get objective() { return objective; },
		get status() { return status; },
		async createGoal(input) { if (objective) throw new Error("duplicate goal"); objective = input.objective; status = "active"; },
		async dropGoal() { objective = undefined; status = undefined; },
		async resumeGoal() { status = "active"; },
		pause() { status = "paused"; },
		complete() { status = "complete"; },
		buildContinuationPrompt() { return status === "active" && `continue: ${objective}`; },
	};
}

test("isolates DevOps goals, continues premature stops, disarms on terminal and abort, and leaves QA alone", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-goal-"));
	try {
	const bindings = new Map();
	const goals = new Map();
	const continuations = [];
	const controller = new AbortController();
	const runtime = {
		async runSubagentFollowUpTurn(input) {
			continuations.push(input.message);
			bindings.get(input.id).onTerminal();
			return { exitCode: 0 };
		},
	};
	const runner = createTaskRunner({
		pi: {}, runtime, getRootContext: () => ({ cwd }),
		registry: { bindAgent: (id, value) => bindings.set(id, value), unbindAgent: (id) => bindings.delete(id) },
		runSubprocessOverride: async (input) => {
			const binding = bindings.get(input.id);
			const goal = goalRuntime();
			goals.set(input.id, goal);
			if (binding.role === "devops") {
				await binding.onContract([], { goalRuntime: goal, getGoalModeState: () => goal.status ? { goal: { status: goal.status } } : undefined });
				expect(goal.objective).toBe(input.task);
				if (input.task === "finish") binding.onTerminal();
				if (input.task === "abort") controller.abort();
			}
			return { exitCode: 0 };
		},
	});
	const run = (cardId, prompt, role = "devops", signal) => runner.run({ id: cardId, cardId, role, epoch: 1, prompt, signal });
	await Promise.all([run("A", "full mission\nchecks\nguards"), run("B", "finish"), run("C", "abort", "devops", controller.signal), run("D", "qa", "qa")]);
	expect(continuations).toEqual(["continue: full mission\nchecks\nguards"]);
	for (const goal of goals.values()) expect(goal.objective).toBeUndefined();
	} finally { await rm(cwd, { force: true, recursive: true }); }
});

test("gate rejects active and paused goals; completed and dropped goals permit terminal calls and missing finish gets a bounded nudge", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-goal-gate-"));
	try {
		const bindings = new Map();
		const goals = new Map();
		const nudges = [];
		const runtime = { async runSubagentFollowUpTurn(input) {
			nudges.push(input.message);
			const binding = bindings.get(input.id);
			expect(await goalFinishError("kanban_finish", binding)).toBeUndefined();
			binding.onTerminal();
			return { exitCode: 0 };
		} };
		const runner = createTaskRunner({ pi: {}, runtime, getRootContext: () => ({ cwd }),
			registry: { bindAgent: (id, value) => bindings.set(id, value), unbindAgent: (id) => bindings.delete(id) },
			runSubprocessOverride: async (input) => {
				const binding = bindings.get(input.id);
				const goal = goalRuntime();
				goals.set(input.id, goal);
				let activeTools = ["read"];
				const session = { goalRuntime: goal, getGoalModeState: () => goal.status ? { goal: { status: goal.status } } : undefined,
					getEnabledToolNames: () => activeTools, async setActiveToolsByName(names) { activeTools = names; } };
				await binding.onContract([], session);
				expect(activeTools).toContain("goal");
				expect((await goalFinishError("kanban_finish", binding)).details.code).toBe("GOAL_NOT_ENDED");
				expect(await goalFinishError("kanban_propose", binding)).toBeUndefined();
				expect(input.signal.aborted).toBe(false);
				goal.pause();
				activeTools = ["read"];
				expect((await goalFinishError("kanban_finish", binding)).isError).toBe(true);
				expect(activeTools).toContain("goal");
				expect(goal.status).toBe("active");
				if (input.task === "blocked") await goal.dropGoal();
				else goal.complete();
				return { exitCode: 0 };
			},
		});
		await Promise.all([runner.run({ id: "A", cardId: "A", role: "devops", prompt: "done" }), runner.run({ id: "B", cardId: "B", role: "devops", prompt: "blocked" })]);
		expect(nudges).toHaveLength(2);
		for (const nudge of nudges) expect(nudge).toContain("goal has ended");
		for (const goal of goals.values()) expect(goal.status).toBeUndefined();
		expect(await goalFinishError("kanban_verdict", { role: "qa", beforeFinish: () => { throw new Error("leak"); } })).toBeUndefined();
		expect(await goalFinishError("kanban_finish", { role: "steward", beforeFinish: () => { throw new Error("leak"); } })).toBeUndefined();
	} finally { await rm(cwd, { force: true, recursive: true }); }
});

test("exhausted goal nudges fail closed instead of silently completing the card", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-goal-limit-"));
	try {
		let binding;
		let calls = 0;
		const goal = goalRuntime();
		const runner = createTaskRunner({ pi: {}, getRootContext: () => ({ cwd }), getMaxGoalNudges: () => 2,
			registry: { bindAgent(_id, next) { binding = next; }, unbindAgent() {} },
			runtime: { async runSubagentFollowUpTurn() { calls++; return { exitCode: 0 }; } },
			runSubprocessOverride: async () => {
				await binding.onContract([], { goalRuntime: goal, getGoalModeState: () => ({ goal: { status: goal.status } }) });
				return { exitCode: 0 };
			},
		});
		const result = await runner.run({ id: "A", cardId: "A", role: "devops", prompt: "unfinished" });
		expect(calls).toBe(2);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("without kanban_finish");
		expect(goal.status).toBeUndefined();
	} finally { await rm(cwd, { force: true, recursive: true }); }
});
