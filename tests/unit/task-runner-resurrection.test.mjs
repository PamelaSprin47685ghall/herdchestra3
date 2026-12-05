import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

const fakeGoal = () => ({
	objective: undefined,
	status: undefined,
	async dropGoal() {
		this.objective = undefined;
		this.status = undefined;
	},
	async createGoal({ objective }) {
		this.objective = objective;
		this.status = "active";
	},
	complete() {
		this.status = "complete";
	},
	buildContinuationPrompt() {},
});

const dirs = [];
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true })));
});

async function harness({ configuredThinkingLevel = () => "low", resolvedThinkingLevel = "low", model = "p/m:low" } = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "herd-resurrect-"));
	dirs.push(cwd);
	const calls = [];
	const tools = [{ name: "read", description: "Read", parameters: { type: "object" } }];
	const parentFile = join(cwd, "parent.jsonl");
	const root = { cwd, agent: { id: "Main" }, sessionManager: { getSessionFile: () => parentFile, getSessionId: () => "root" } };
	const bindings = new Map();
	const opts = {
		pi: { getAllTools: () => tools },
		registry: { bindAgent: (id, binding) => bindings.set(id, binding), unbindAgent: (id) => bindings.delete(id) },
		getRootContext: () => root,
	};
	const runtime = {
		VERSION: "19.4.1",
		async runSubagentFollowUpTurn(input) {
			calls.push({ resume: input.message, id: input.id });
			bindings.get(input.id).onTerminal("goal");
			return { exitCode: 0, output: "continued", resolvedModel: "p/m:low", resolvedThinkingLevel: "low" };
		},
	};
	const live = { goalRuntime: fakeGoal(), model: { provider: "p", id: "m" }, configuredThinkingLevel };
	const runSubprocessOverride = async (input) => {
		await bindings.get(input.id).onContract(tools, live);
		bindings.get(input.id).onTerminal("goal");
		const file = join(input.artifactsDir, `${input.id}.jsonl`);
		await writeFile(file, input.task, { flag: "wx" });
		calls.push({
			fresh: input.task,
			id: input.id,
			file,
			parent: input.sessionFile,
			parentAgentId: input.parentAgentId,
			root: input.rootSessionId,
			keepAlive: input.keepAlive,
			detached: input.detached,
		});
		return { exitCode: 0, output: "fresh", resolvedModel: model, resolvedThinkingLevel };
	};
	const runner = createTaskRunner({ ...opts, runtime, runSubprocessOverride });
	const checkpoints = [];
	const spec = {
		id: "W-004#1",
		workerId: "W-004",
		role: "worker",
		epoch: 1,
		prompt: "full closure",
		model,
		onSessionRef: (ref) => checkpoints.push(ref),
	};
	const first = await runner.run(spec);
	return {
		cwd,
		calls,
		tools,
		runtime,
		runner,
		first,
		parentFile,
		bindings,
		live,
		checkpoints,
		next: {
			...spec,
			id: "W-004#2",
			epoch: 2,
			allowResume: true,
			sessionRef: first.sessionRef,
			resumePrompt: "incremental closure delta",
		},
	};
}

test("persists Worker child transcripts inside parent session tree without creating .kanban/ and resumes warm prefix", async () => {
	const { cwd, calls, runner, first, parentFile, next } = await harness();
	const file = join(cwd, "parent", "W-004-worker.jsonl");
	expect(first.sessionRef).toMatchObject({ agentId: "W-004-worker", sessionFile: file, model: "p/m:low", effort: "low" });
	expect(calls[0]).toEqual({
		fresh: "full closure",
		id: "W-004-worker",
		file,
		parent: parentFile,
		parentAgentId: "Main",
		root: "root",
		keepAlive: true,
		detached: true,
	});
	const result = await runner.run(next);
	expect(result.sessionResumed).toBe(true);
	expect(calls.slice(1)).toEqual([{ resume: "incremental closure delta", id: "W-004-worker" }]);
});
