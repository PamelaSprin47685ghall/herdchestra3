import { expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProcessRegistry, resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { DEFAULT_SPAWN_MODEL, compatibilityKey, agentDefinition } from "../../host-omp/src/domain/task-runner-policy.mjs";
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

test("cancelling while a parked QA session revives prevents prompt admission and releases its native handle", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-parked-"));
	const registry = getProcessRegistry();
	try {
		const controller = new AbortController();
		const ready = Promise.withResolvers();
		const revived = Promise.withResolvers();
		const inventory = [];
		const sessionFile = join(cwd, ".kanban", "agent-sessions", "K-001-qa.jsonl");
		await mkdir(join(cwd, ".kanban", "agent-sessions"), { recursive: true });
		await writeFile(sessionFile, '{"type":"session"}\n');
		const spec = { id: "K-001:qa#7", cardId: "K-001", epoch: 7, role: "qa", prompt: "full review", resumePrompt: "incremental review", allowResume: true, signal: controller.signal };
		let native;
		let released;
		let prompt;
		const runtime = {
			VERSION: "19.4.1",
			AgentRegistry: { global: () => ({ get: () => native, register: (ref) => native = ref, unregister: () => { native = undefined; } }) },
			AgentLifecycleManager: { global: () => ({ async release(id, ref) { released = [id, ref]; native = undefined; } }) },
			async runSubagentFollowUpTurn(input) {
				ready.resolve({ id: input.id, signal: input.signal });
				await revived.promise;
				prompt = input.message;
				return { exitCode: 0 };
			},
		};
		const checkpoint = { agentId: "K-001-qa", sessionFile, toolFingerprint: "tools", compatibilityKey: compatibilityKey({ runtime, agent: agentDefinition(spec, DEFAULT_SPAWN_MODEL), inventory, selector: DEFAULT_SPAWN_MODEL }) };
		const runner = createTaskRunner({ pi: { getAllTools: () => inventory }, registry, runtime, extensionPath: null, getRootContext: () => ({ cwd }),
			runSubprocessOverride: () => { throw Error("must not spawn after cancel"); },
		});
		const run = runner.run({ ...spec, sessionRef: checkpoint });
		const { id, signal } = await ready.promise;
		const parked = native;
		controller.abort();
		expect(signal.aborted).toBe(true);
		expect(registry.bindingOf(id)).toBeNull();
		revived.resolve();
		expect(await run).toMatchObject({ aborted: true, sessionRef: null });
		expect(prompt).toBeUndefined();
		expect(released).toEqual([id, parked]);
	} finally {
		resetProcessRegistry();
		await rm(cwd, { force: true, recursive: true });
	}
});

test("omitted getMaxGoalNudges defaults to unbounded: continuations run past 2 until external abort terminates the loop", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-goal-unbounded-"));
	try {
		let binding;
		let calls = 0;
		const goal = goalRuntime();
		const controller = new AbortController();
		const runner = createTaskRunner({ pi: {}, getRootContext: () => ({ cwd }),
			registry: { bindAgent(_id, next) { binding = next; }, unbindAgent() {} },
			runtime: { async runSubagentFollowUpTurn(input) {
				calls++;
				if (calls >= 4) controller.abort();
				input.signal.throwIfAborted();
				return { exitCode: 0 };
			} },
			runSubprocessOverride: async () => {
				await binding.onContract([], { goalRuntime: goal, getGoalModeState: () => ({ goal: { status: goal.status } }) });
				return { exitCode: 0 };
			},
		});
		const result = await runner.run({ id: "A", cardId: "A", role: "devops", prompt: "unfinished", signal: controller.signal });
		// No 2-nudge cap: the 4th continuation fires and the external abort — not
		// nudge exhaustion — terminates the loop.
		expect(calls).toBe(4);
		expect(result.aborted).toBe(true);
		expect(result.error ?? "").not.toContain("without a terminal goal operation");
		expect(goal.status).toBeUndefined();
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
		expect(result.error).toContain("without a terminal goal operation");
		expect(goal.status).toBeUndefined();
	} finally { await rm(cwd, { force: true, recursive: true }); }
});
