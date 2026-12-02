import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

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
			return { exitCode: 0, output: "continued", resolvedModel: "p/m:low", resolvedThinkingLevel: "low" };
		},
	};
	const live = { model: { provider: "p", id: "m" }, configuredThinkingLevel };
	const runSubprocessOverride = async (input) => {
		bindings.get(input.id).onContract(tools, live);
		const file = join(input.artifactsDir, `${input.id}.jsonl`);
		await writeFile(file, input.task, { flag: "wx" });
		calls.push({ fresh: input.task, id: input.id, file, parent: input.sessionFile, parentAgentId: input.parentAgentId, root: input.rootSessionId, keepAlive: input.keepAlive });
		return { exitCode: 0, output: "fresh", resolvedModel: model, resolvedThinkingLevel };
	};
	const runner = createTaskRunner({ ...opts, runtime, runSubprocessOverride });
	const checkpoints = [];
	const spec = { id: "K-004:devops#1", cardId: "K-004", role: "devops", stage: "devops", epoch: 1, prompt: "full contract", model, onSessionRef: (ref) => checkpoints.push(ref) };
	const first = await runner.run(spec);
	return { cwd, calls, tools, runtime, runner, first, parentFile, bindings, live, checkpoints, next: { ...spec, id: "K-004:devops#3", epoch: 3, allowResume: true, sessionRef: first.sessionRef, resumePrompt: "QA REVISE feedback only" } };
}

test("persists a stable child with parent linkage and sends only the follow-up for a compatible file", async () => {
	const { cwd, calls, runner, first, parentFile, next } = await harness();
	const file = join(cwd, ".kanban", "agent-sessions", "K-004-devops.jsonl");
	expect(first.sessionRef).toMatchObject({ agentId: "K-004-devops", sessionFile: file, model: "p/m:low", effort: "low" });
	expect(calls[0]).toEqual({ fresh: "full contract", id: "K-004-devops", file, parent: parentFile, parentAgentId: "Main", root: "root", keepAlive: false });
	const result = await runner.run(next);
	expect(result.sessionResumed).toBe(true);
	expect(calls.slice(1)).toEqual([{ resume: "QA REVISE feedback only", id: "K-004-devops" }]);
});

test.each(["off", null, "low"])("cold revival reported as off with a checkpoint effort of %s", async (savedEffort) => {
	const { calls, bindings, tools, live, runtime, runner, first, next, checkpoints } = await harness({ configuredThinkingLevel: null, resolvedThinkingLevel: null, model: "p/m" });
	expect(checkpoints[1].effort).toBe("off");
	expect(first.sessionRef.effort).toBe("off");
	next.sessionRef = { ...first.sessionRef, effort: savedEffort };
	runtime.runSubagentFollowUpTurn = async (input) => {
		bindings.get(input.id).onContract(tools, { ...live, configuredThinkingLevel: () => "off" });
		calls.push({ resume: input.message });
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
		bindings.get(input.id).onContract([...tools, { name: "unexpected", parameters: {} }], live);
		calls.push({ resume: input.message });
	};
	next.prompt = "updated full contract";
	const result = await runner.run(next);
	expect(result.sessionResumed).toBe(false);
	expect(result.ok).toBe(true);
	expect(calls.slice(1).map((call) => call.fresh)).toEqual([next.prompt]);
	expect(await readFile(first.sessionRef.sessionFile, "utf8")).toBe(next.prompt);
});
