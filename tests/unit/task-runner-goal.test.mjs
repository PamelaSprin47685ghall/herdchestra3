import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProcessRegistry, resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

function goalRuntime() {
	let objective;
	let status;
	return {
		get objective() {
			return objective;
		},
		get status() {
			return status;
		},
		async createGoal(input) {
			if (objective) throw new Error("duplicate goal");
			objective = input.objective;
			status = "active";
		},
		async dropGoal() {
			objective = undefined;
			status = undefined;
		},
		async resumeGoal() {
			status = "active";
		},
		buildContinuationPrompt() {
			return status === "active" && `continue: ${objective}`;
		},
	};
}

test("isolates Worker goals, continues premature stops, and disarms on terminal and abort", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-goal-"));
	try {
		const bindings = new Map();
		const goals = new Map();
		const continuations = [];
		const controller = new AbortController();
		const runtime = {
			async runSubagentFollowUpTurn(input) {
				continuations.push(input.message);
				bindings.get(input.id).onTerminal("goal");
				return { exitCode: 0 };
			},
		};
		const runner = createTaskRunner({
			pi: {},
			runtime,
			getRootContext: () => ({ cwd }),
			registry: { bindAgent: (id, value) => bindings.set(id, value), unbindAgent: (id) => bindings.delete(id) },
			runSubprocessOverride: async (input) => {
				const binding = bindings.get(input.id);
				const goal = goalRuntime();
				goals.set(input.id, goal);
				await binding.onContract([], {
					goalRuntime: goal,
					getGoalModeState: () => (goal.status ? { goal: { status: goal.status } } : undefined),
				});
				expect(goal.objective).toBe(input.task);
				if (input.task === "finish") binding.onTerminal("goal");
				if (input.task === "abort") controller.abort();
				return { exitCode: 0 };
			},
		});
		const run = (workerId, prompt, signal) =>
			runner.run({ id: `${workerId}#1`, workerId, role: "worker", epoch: 1, prompt, signal });
		await Promise.all([
			run("W-001", "full closure yaml"),
			run("W-002", "finish"),
			run("W-003", "abort", controller.signal),
		]);
		expect(continuations).toEqual(["continue: full closure yaml"]);
		for (const goal of goals.values()) expect(goal.objective).toBeUndefined();
	} finally {
		await rm(cwd, { force: true, recursive: true });
	}
});

test("cancelling while a parked Worker session revives prevents prompt admission and releases its native handle", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-parked-"));
	const registry = getProcessRegistry();
	try {
		const controller = new AbortController();
		const ready = Promise.withResolvers();
		const revived = Promise.withResolvers();
		const parentFile = join(cwd, "root.jsonl");
		const artifactsDir = join(cwd, "root");
		const sessionFile = join(artifactsDir, "W-001-worker.jsonl");
		await mkdir(artifactsDir, { recursive: true });
		await writeFile(sessionFile, '{"type":"session"}\n');

		let released = false;
		const regEntries = new Map();
		const ompRegistry = {
			get: (id) => regEntries.get(id),
			register: (entry) => {
				regEntries.set(entry.id, entry);
				return entry;
			},
			unregister: (id) => regEntries.delete(id),
		};
		const runtime = {
			VERSION: "19.4.1",
			AgentRegistry: { global: () => ompRegistry },
			AgentLifecycleManager: {
				global: () => ({
					async release(id) {
						released = true;
						regEntries.delete(id);
					},
				}),
			},
			async runSubagentFollowUpTurn(input) {
				ready.resolve();
				await revived.promise;
				return { exitCode: 0, output: input.message };
			},
		};
		const tools = [{ name: "read", description: "Read", parameters: { type: "object" } }];
		const runner = createTaskRunner({
			pi: { getAllTools: () => tools },
			runtime,
			registry,
			getRootContext: () => ({
				cwd,
				agent: { id: "Main" },
				sessionManager: { getSessionFile: () => parentFile, getSessionId: () => "root" },
			}),
			runSubprocessOverride: async (input) => {
				const binding = registry.bindingOf(input.id);
				await writeFile(join(input.artifactsDir, `${input.id}.jsonl`), '{"type":"session"}\n');
				await binding.onContract(tools, {
					goalRuntime: goalRuntime(),
					model: { provider: "p", id: "m" },
					configuredThinkingLevel: () => "off",
				});
				binding.onTerminal("goal");
				return { exitCode: 0, resolvedModel: "p/m" };
			},
		});

		const first = await runner.run({
			id: "W-001#1",
			workerId: "W-001",
			role: "worker",
			epoch: 1,
			prompt: "initial",
			model: "p/m",
		});
		expect(first.sessionRef).toBeTruthy();

		const pending = runner.run({
			id: "W-001#2",
			workerId: "W-001",
			role: "worker",
			epoch: 2,
			prompt: "initial",
			resumePrompt: "delta",
			allowResume: true,
			sessionRef: first.sessionRef,
			model: "p/m",
			signal: controller.signal,
		});
		await ready.promise;
		controller.abort("CANCEL");
		revived.resolve();
		const res = await pending;
		expect(res.aborted).toBe(true);
		expect(released).toBe(true);
	} finally {
		resetProcessRegistry();
		await rm(cwd, { force: true, recursive: true });
	}
});
