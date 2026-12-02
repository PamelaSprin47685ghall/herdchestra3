import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

const fakeGoal = () => ({ objective: undefined, status: undefined, async dropGoal() { this.objective = undefined; this.status = undefined; }, async createGoal({ objective }) { this.objective = objective; this.status = "active"; }, complete() { this.status = "complete"; }, buildContinuationPrompt() {} });
const dirs = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true }))); });

async function harness({ configuredThinkingLevel = () => "low", resolvedThinkingLevel = "low", model = "p/m:low" } = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "herd-resurrect-"));
	dirs.push(cwd);
	const calls = [];
	const tools = [{ name: "read", description: "Read", parameters: { type: "object" } }];
	const parentFile = join(cwd, "parent.jsonl");
	const root = { cwd, agent: { id: "Main" }, sessionManager: { getSessionFile: () => parentFile, getSessionId: () => "root" } };
	const bindings = new Map();
	const opts = { pi: { getAllTools: () => tools }, registry: { bindAgent: (id, binding) => bindings.set(id, binding), unbindAgent: (id) => bindings.delete(id) }, getRootContext: () => root };
	const runtime = {
		VERSION: "19.4.1",
		async runSubagentFollowUpTurn(input) {
			calls.push({ resume: input.message, id: input.id });
			bindings.get(input.id).onTerminal();
			return { exitCode: 0, output: "continued", resolvedModel: "p/m:low", resolvedThinkingLevel: "low" };
		},
	};
	const live = { goalRuntime: fakeGoal(), model: { provider: "p", id: "m" }, configuredThinkingLevel };
	const runSubprocessOverride = async (input) => {
		await bindings.get(input.id).onContract(tools, live);
		bindings.get(input.id).onTerminal();
		const file = join(input.artifactsDir, `${input.id}.jsonl`);
		await writeFile(file, input.task, { flag: "wx" });
		calls.push({ fresh: input.task, id: input.id, file, parent: input.sessionFile, parentAgentId: input.parentAgentId, root: input.rootSessionId, keepAlive: input.keepAlive, detached: input.detached });
		return { exitCode: 0, output: "fresh", resolvedModel: model, resolvedThinkingLevel };
	};
	const runner = createTaskRunner({ ...opts, runtime, runSubprocessOverride });
	const checkpoints = [];
	const spec = { id: "K-004:devops#1", cardId: "K-004", role: "devops", stage: "devops", epoch: 1, prompt: "full contract", model, onSessionRef: (ref) => checkpoints.push(ref) };
	const first = await runner.run(spec);
	return { cwd, calls, tools, runtime, runner, first, parentFile, bindings, live, checkpoints, next: { ...spec, id: "K-004:devops#3", epoch: 3, allowResume: true, sessionRef: first.sessionRef, resumePrompt: "QA REVISE feedback only" } };
}

test("persists child transcripts inside parent session tree for Agent Hub visibility and keeps alive", async () => {
	const { cwd, calls, runner, first, parentFile, next } = await harness();
	const file = join(cwd, "parent", "K-004-devops.jsonl");
	expect(first.sessionRef).toMatchObject({ agentId: "K-004-devops", sessionFile: file, model: "p/m:low", effort: "low" });
	expect(calls[0]).toEqual({ fresh: "full contract", id: "K-004-devops", file, parent: parentFile, parentAgentId: "Main", root: "root", keepAlive: true, detached: true });
	const result = await runner.run(next);
	expect(result.sessionResumed).toBe(true);
	expect(calls.slice(1)).toEqual([{ resume: "QA REVISE feedback only", id: "K-004-devops" }]);
	// QA also places its transcript in the parent session tree with a safe agent id and detached/keepAlive flags.
	const qaResult = await runner.run({ id: "K-004:qa#2", cardId: "K-004", role: "qa", stage: "qa", epoch: 2, label: "[K-004] QA: verify", prompt: "verify checks", model: "p/m:low" });
	expect(qaResult.ok).toBe(true);
	expect(calls.at(-1)).toMatchObject({ id: "K-004-qa-2", file: join(cwd, "parent", "K-004-qa-2.jsonl"), keepAlive: true, detached: true });
});

test("live idle DevOps session validates contract directly on follow-up and releases on drift", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-live-"));
	dirs.push(cwd);
	const tools = [{ name: "read", description: "Read", parameters: { type: "object" } }];
	const parentFile = join(cwd, "parent.jsonl");
	const root = { cwd, agent: { id: "Main" }, sessionManager: { getSessionFile: () => parentFile, getSessionId: () => "root" } };
	const bindings = new Map();
	const regEntries = new Map();
	const released = [];
	const registryApi = {
		get: (id) => regEntries.get(id),
		register: (entry) => { regEntries.set(entry.id, entry); return entry; },
		unregister: (id, expected) => { if (regEntries.get(id) === expected) regEntries.delete(id); },
	};
	let liveTools = [...tools];
	const liveSession = {
		goalRuntime: fakeGoal(),
		getGoalModeState() { return this.goalRuntime.status ? { goal: { status: this.goalRuntime.status } } : undefined; },
		model: { provider: "p", id: "m" },
		configuredThinkingLevel: () => "low",
		getEnabledToolNames: () => liveTools.map((t) => t.name),
		getAllToolInfos: () => liveTools,
	};
	const calls = [];
	const runtime = {
		VERSION: "19.4.1",
		AgentRegistry: { global: () => registryApi },
		AgentLifecycleManager: {
			global: () => ({
				async release(id, ref) {
					released.push(id);
					ref.session = null;
					regEntries.delete(id);
				},
			}),
		},
		async runSubagentFollowUpTurn(input) {
			expect(liveSession.goalRuntime.objective).toBe("full\n\nfollow up");
			const binding = bindings.get(input.id);
			expect(await binding.beforeFinish()).toContain("goal has not ended");
			expect(input.signal.aborted).toBe(false);
			liveSession.goalRuntime.complete();
			expect(await binding.beforeFinish()).toBeUndefined();
			calls.push({ resume: input.message, id: input.id });
			bindings.get(input.id).onTerminal();
			return { exitCode: 0, output: "continued" };
		},
	};
	const runSubprocessOverride = async (input) => {
		await bindings.get(input.id).onContract(tools, liveSession);
		bindings.get(input.id).onTerminal();
		const file = join(input.artifactsDir, `${input.id}.jsonl`);
		await writeFile(file, input.task, { flag: "wx" });
		regEntries.set(input.id, { id: input.id, sessionFile: file, status: "idle", session: liveSession });
		calls.push({ fresh: input.task, id: input.id });
		return { exitCode: 0, output: "fresh", resolvedModel: "p/m:low", resolvedThinkingLevel: "low" };
	};
	const runner = createTaskRunner({
		pi: { getAllTools: () => tools },
		registry: { bindAgent: (id, b) => bindings.set(id, b), unbindAgent: (id) => bindings.delete(id) },
		getRootContext: () => root,
		runtime,
		runSubprocessOverride,
	});
	const spec = { id: "K-009:devops#1", cardId: "K-009", role: "devops", stage: "devops", epoch: 1, prompt: "full", model: "p/m:low" };
	const first = await runner.run(spec);
	const resumed = await runner.run({ ...spec, epoch: 3, allowResume: true, sessionRef: first.sessionRef, resumePrompt: "follow up" });
	expect(resumed.sessionResumed).toBe(true);
	expect(calls.at(-1)).toEqual({ resume: "follow up", id: "K-009-devops" });
	// Now drift the live session's tools -> must release the live session and spawn fresh cleanly.
	liveTools = [...tools, { name: "extra", description: "Extra", parameters: {} }];
	const drifted = await runner.run({ ...spec, epoch: 5, allowResume: true, sessionRef: first.sessionRef, resumePrompt: "follow up 2", prompt: "fresh after drift" });
	expect(drifted.sessionResumed).toBe(false);
	expect(released).toEqual(["K-009-devops"]);
	expect(calls.at(-1)).toEqual({ fresh: "fresh after drift", id: "K-009-devops" });
});

test.each(["off", null, "low"])("cold revival reported as off with a checkpoint effort of %s", async (savedEffort) => {
	const { calls, bindings, tools, live, runtime, runner, first, next, checkpoints } = await harness({ configuredThinkingLevel: null, resolvedThinkingLevel: null, model: "p/m" });
	expect(checkpoints[1].effort).toBe("off");
	expect(first.sessionRef.effort).toBe("off");
	next.sessionRef = { ...first.sessionRef, effort: savedEffort };
	runtime.runSubagentFollowUpTurn = async (input) => {
		await bindings.get(input.id).onContract(tools, { ...live, configuredThinkingLevel: () => "off" });
		calls.push({ resume: input.message });
		bindings.get(input.id).onTerminal();
		return { exitCode: 0, output: "continued" };
	};
	const result = await runner.run(next);
	expect(result.sessionResumed).toBe(savedEffort !== "low");
	expect(calls.slice(1).map((call) => call.resume ?? call.fresh)).toEqual([savedEffort === "low" ? next.prompt : next.resumePrompt]);
});

test.each(["missing file", "model change", "effort change", "schema change", "revival error"])("%s starts a new transcript with the full prompt", async (scenario) => {
	const { calls, tools, runtime, runner, first, next } = await harness();
	const file = first.sessionRef.sessionFile;
	if (scenario === "missing file") await unlink(file);
	if (scenario === "model change") next.model = "p/different";
	if (scenario === "effort change") next.effort = "hi";
	if (scenario === "schema change") tools[0].parameters.additionalProperties = false;
	if (scenario === "revival error") runtime.runSubagentFollowUpTurn = async ({ message }) => { calls.push({ resume: message }); throw new Error("revival refused"); };
	next.prompt = "updated full contract";
	const result = await runner.run(next);
	expect(result.sessionResumed).toBe(false);
	expect(result.ok).toBe(true);
	expect(calls.slice(1).filter((call) => "resume" in call)).toHaveLength(Number(scenario === "revival error"));
	expect(await readFile(file, "utf8")).toBe(next.prompt);
});

test("cold-revived schema drift blocks reading the compact message and uses the full contract", async () => {
	const { calls, bindings, tools, live, runtime, runner, first, next } = await harness();
	runtime.runSubagentFollowUpTurn = async (input) => {
		await bindings.get(input.id).onContract([...tools, { name: "unexpected", parameters: {} }], live);
		calls.push({ resume: input.message });
	};
	next.prompt = "updated full contract";
	const result = await runner.run(next);
	expect(result.sessionResumed).toBe(false);
	expect(result.ok).toBe(true);
	expect(calls.slice(1).map((call) => call.fresh)).toEqual([next.prompt]);
	expect(await readFile(first.sessionRef.sessionFile, "utf8")).toBe(next.prompt);
});
