import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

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
			return { exitCode: 0, output: "continued", resolvedModel: "p/m:low", resolvedThinkingLevel: "low" };
		},
	};
	const live = { model: { provider: "p", id: "m" }, configuredThinkingLevel };
	const runSubprocessOverride = async (input) => {
		bindings.get(input.id).onContract(tools, live);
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

test("resurrecting a running Worker waits for prior abort without disposing the reused native session", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-resurrect-live-"));
	dirs.push(cwd);
	const parentFile = join(cwd, "parent.jsonl");
	const sessionFile = join(cwd, "parent", "W-001-worker.jsonl");
	const events = [];
	const tools = [{ name: "read", description: "Read", parameters: { type: "object" } }];
	const bindings = new Map();
	const registry = {
		bindAgent: (id, binding) => {
			const prev = bindings.get(id);
			if (prev && prev !== binding) prev.onSuperseded?.();
			bindings.set(id, binding);
		},
		unbindAgent: (id, expected) => {
			if (bindings.get(id) === expected) bindings.delete(id);
		},
		bindingOf: (id) => bindings.get(id) ?? null,
	};
	const liveSession = {
		model: { provider: "p", id: "m" },
		configuredThinkingLevel: () => "low",
		getEnabledToolNames: () => ["read"],
		getAllToolInfos: () => tools,
		async abort() {
			events.push("abort:start");
			await Bun.sleep(15);
			events.push("abort:end");
		},
		async dispose() {
			events.push("session:dispose");
		},
	};
	const ompEntries = new Map();
	const ompRegistry = {
		get: (id) => ompEntries.get(id),
		register: (entry) => {
			ompEntries.set(entry.id, entry);
			return entry;
		},
		unregister: (id, expected) => {
			if (ompEntries.get(id) === expected) ompEntries.delete(id);
		},
	};
	const lifecycle = {
		async release(id, prior) {
			events.push(`lifecycle:release:${id}`);
			await prior.session?.dispose?.();
			ompRegistry.unregister(id, prior);
		},
	};
	let firstStarted;
	const firstReady = new Promise((resolve) => {
		firstStarted = resolve;
	});
	const runtime = {
		VERSION: "19.4.4",
		AgentRegistry: { global: () => ompRegistry },
		AgentLifecycleManager: { global: () => lifecycle },
		async runSubagentFollowUpTurn(input) {
			events.push(`resume:start:${input.id}`);
			bindings.get(input.id).onContract(tools, liveSession);
			const msg = input.message;
			events.push(`resume:msg:${msg}`);
			return { exitCode: 0, output: "resumed-ok", resolvedModel: "p/m:low", resolvedThinkingLevel: "low" };
		},
	};
	const runSubprocessOverride = async (input) => {
		const binding = bindings.get(input.id);
		binding.onContract(tools, liveSession);
		await writeFile(sessionFile, input.task, { flag: "w" });
		ompRegistry.register({ id: input.id, sessionFile, session: liveSession, status: "running" });
		firstStarted();
		await new Promise((resolve) => input.signal.addEventListener("abort", resolve, { once: true }));
		return { exitCode: 1, aborted: true, output: "", error: "Request was aborted" };
	};
	const root = { cwd, agent: { id: "Main" }, sessionManager: { getSessionFile: () => parentFile, getSessionId: () => "root" } };
	const runner = createTaskRunner({
		pi: { getAllTools: () => tools },
		registry,
		getRootContext: () => root,
		runtime,
		runSubprocessOverride,
	});

	let checkpoint = null;
	const abortFirst = new AbortController();
	const firstPromise = runner.run({
		id: "W-001#1",
		workerId: "W-001",
		role: "worker",
		epoch: 1,
		prompt: "initial closure",
		model: "p/m:low",
		signal: abortFirst.signal,
		onSessionRef: (ref) => {
			checkpoint = ref;
		},
	});
	await firstReady;
	expect(checkpoint).toBeTruthy();

	// Simulate todo_resurrect on a running Worker: abort epoch 1 and immediately start epoch 2.
	abortFirst.abort("TODO_RESURRECT");
	const secondPromise = runner.run({
		id: "W-001#2",
		workerId: "W-001",
		role: "worker",
		epoch: 2,
		prompt: "full closure",
		resumePrompt: "added T-008",
		allowResume: true,
		sessionRef: checkpoint,
		model: "p/m:low",
	});

	const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
	expect(firstResult.aborted).toBe(true);
	expect(secondResult.ok).toBe(true);
	expect(secondResult.sessionResumed).toBe(true);
	expect(secondResult.text).toBe("resumed-ok");
	expect(events).toEqual([
		"abort:start",
		"abort:end",
		"resume:start:W-001-worker",
		"resume:msg:added T-008",
	]);
	expect(events).not.toContain("lifecycle:release:W-001-worker");
	expect(events).not.toContain("session:dispose");

	// Contrast: cancelling without a successor still releases the native session cleanly.
	const abortCancel = new AbortController();
	let thirdStarted;
	const thirdReady = new Promise((resolve) => {
		thirdStarted = resolve;
	});
	runtime.runSubagentFollowUpTurn = async (input) => {
		thirdStarted();
		await new Promise((resolve) => input.signal.addEventListener("abort", resolve, { once: true }));
		return { exitCode: 1, aborted: true, output: "" };
	};
	const thirdPromise = runner.run({
		id: "W-001#3",
		workerId: "W-001",
		role: "worker",
		epoch: 3,
		prompt: "full closure",
		resumePrompt: "cancel me",
		allowResume: true,
		sessionRef: secondResult.sessionRef,
		model: "p/m:low",
		signal: abortCancel.signal,
	});
	await thirdReady;
	abortCancel.abort("TODO_CANCEL");
	const thirdResult = await thirdPromise;
	expect(thirdResult.aborted).toBe(true);
	expect(events).toContain("lifecycle:release:W-001-worker");
	expect(events).toContain("session:dispose");
});
