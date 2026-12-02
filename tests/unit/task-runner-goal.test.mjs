import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

function goalRuntime() {
	let objective;
	return {
		get objective() { return objective; },
		async createGoal(input) { if (objective) throw new Error("duplicate goal"); objective = input.objective; },
		async dropGoal() { objective = undefined; },
		buildContinuationPrompt() { return objective && `continue: ${objective}`; },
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
				await binding.onContract([], { goalRuntime: goal });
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
