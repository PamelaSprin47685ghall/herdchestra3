// End-to-end host-omp integration tests:
//   - Role-based tool gating and native built-in WriteLock wrapping
//   - File-backed Kanban paths, subscriptions, and read-only peer boards
//   - Full lifecycle: User -> Steward flatMap -> DevOps -> QA APPROVE -> Steward ack -> quiescence
//   - Side-triage proposal + dismiss + parallel execution + manual fan-in
//   - Crash recovery from `.kanban/board.json` + JSONL `.kanban/cards/<id>.log`
//   - Esc / ctx.abort hard stop + `/kanban`, `/kanban-pause`, `/kanban-stop`, `/kanban-resume`, `/kanban-diag`

import { once } from "node:events";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createKanbanStorage } from "../../host-omp/src/host/storage.mjs";
import { deserializeBoard } from "../../src/station/domain/board-codec.mjs";
import { StatusMode, loadOmp } from "./host-status-fixture.mjs";

const tempDirs = [];
async function untilStageReady(predicate) {
	const deadline = Date.now() + 1000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("DevOps stage did not reach the native runner");
		await Bun.sleep(1);
	}
}

function makeTempDir() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "herd3-host-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetProcessRegistry();
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function createFakePi() {
	const handlers = new Map();
	const tools = new Map();
	const commands = new Map();
	const eventListeners = new Map();
	const activeToolsHistory = [];
	const wakeMessages = [];
	const registered = [];
	const builtIns = [
		{ name: "read", label: "Read", description: "Read file", parameters: { type: "object" } },
		{ name: "grep", label: "Grep", description: "Search", parameters: { type: "object" } },
		{ name: "edit", label: "Edit", description: "Edit file", parameters: { type: "object" } },
		{ name: "write", label: "Write", description: "Write file", parameters: { type: "object" } },
		{ name: "bash", label: "Bash", description: "Run shell", parameters: { type: "object" } },
		{ name: "task", label: "Task", description: "Spawn subagent", parameters: { type: "object" } },
		{ name: "ask", label: "Ask", description: "Ask user", parameters: { type: "object" } },
		...[
			"goal", "report_issue", "think", "todo", "debug", "find", "ast_grep", "apply_patch", "eval", "lsp", "web_search", "wait",
			"manage_skill", "security_scan", "github", "gitlab", "checkpoint", "rewind", "memory_edit", "retain", "recall", "reflect", "learn", "ast_edit", "glob",
		].map((name) => ({ name })),
	];
	for (const tool of builtIns) {
		tool.parameters = { type: "object", properties: { path: { type: "string", description: "Local path" } } };
		tool.renderCall = () => `native call ${tool.name}`;
		tool.renderResult = () => `native result ${tool.name}`;
		tool.execute = (_id, params, signal, _update, ctx) => ctx.native(tool.name, params, signal);
		tools.set(tool.name, tool);
	}
	tools.set("plugin_custom", { name: "plugin_custom", sourceInfo: { source: "extension" } });
	tools.set("mcp__test__tool", { name: "mcp__test__tool", sourceInfo: { source: "mcp" } });

	let activeTools = builtIns.map((b) => b.name);

	return {
		handlers,
		tools,
		commands,
		activeToolsHistory,
		wakeMessages,
		registered,
		builtIns,
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
		},
		async emit(event, payload, ctx) {
			let last;
			for (const fn of handlers.get(event) ?? []) {
				const res = await fn(payload, ctx);
				if (res !== undefined) last = res;
			}
			return last;
		},
		registerTool(def) {
			registered.push(def.name);
			tools.set(def.name, def);
		},
		registerCommand(name, opts) {
			commands.set(name, opts);
		},
		getAllTools() {
			return [...tools.values()];
		},
		getActiveTools() {
			return [...activeTools];
		},
		async setActiveTools(names) {
			activeTools = [...names];
			activeToolsHistory.push([...names]);
		},
		async sendUserMessage(prompt, opts) {
			wakeMessages.push({ prompt, opts });
		},
		events: {
			on(channel, fn) {
				if (!eventListeners.has(channel)) eventListeners.set(channel, new Set());
				eventListeners.get(channel).add(fn);
				return () => eventListeners.get(channel)?.delete(fn);
			},
			off(channel, fn) {
				eventListeners.get(channel)?.delete(fn);
			},
			emit(channel, payload) {
				for (const fn of [...(eventListeners.get(channel) ?? [])]) fn(payload);
			},
		},
	};
}

function makeRootCtx(cwd, { hasUI = false } = {}) {
	const mode = new StatusMode();
	const notifications = [];
	const jobs = new Map();
	let nextJob = 1;
	let aborted = false;
	let goalState;
	const goalRuntime = {
		async createGoal({ objective }) { goalState = { enabled: true, goal: { objective, status: "active" } }; },
		async dropGoal() { goalState = undefined; },
		async resumeGoal() { goalState.enabled = true; goalState.goal.status = "active"; },
		async pauseGoal() { goalState.enabled = false; goalState.goal.status = "paused"; },
		async completeGoalFromTool() { goalState.enabled = false; goalState.goal.status = "complete"; },
		buildContinuationPrompt() { return goalState?.goal.status === "active" ? "continue goal" : undefined; },
	};

	return {
		cwd,
		hasUI,
		agent: { id: "main", kind: "main" },
		mode,
		notifications,
		jobs,
		get aborted() {
			return aborted;
		},
		abort() {
			aborted = true;
		},
		session: {
			getToolByName: () => undefined,
			goalRuntime,
			getGoalModeState: () => goalState,
			asyncJobManager: {
				register(type, label, run) {
					const id = `job-${nextJob++}`;
					jobs.set(id, { type, label, acked: false, done: false });
					Promise.resolve(run()).finally(() => {
						const entry = jobs.get(id);
						if (entry) entry.done = true;
					});
					return id;
				},
				acknowledgeDeliveries(ids) {
					for (const id of ids) {
						const entry = jobs.get(id);
						if (entry) entry.acked = true;
					}
				},
			},
		},
		ui: {
			...mode.ui,
			notify(msg, level) {
				notifications.push({ msg, level });
			},
		},
	};
}

function attachTools(pi, ctx) {
	ctx.native ??= async (name, params) => {
		if (name !== "goal") return nativeFiles(name, params);
		const goal = ctx.session.getGoalModeState().goal;
		const runtime = ctx.session.goalRuntime;
		if (params.op === "complete") await runtime.completeGoalFromTool();
		if (params.op === "pause") await runtime.pauseGoal();
		if (params.op === "drop") { await runtime.dropGoal(); goal.status = "dropped"; }
		return { content: [{ type: "text", text: goal.status }], details: { goal } };
	};
	ctx.session.getToolByName = (name) => pi.tools.get(name);
	return ctx;
}

function nativeFiles(name, { path: file, offset = 1, limit, content, old_string, new_string }) {
	if (name === "read") {
		if (statSync(file).isDirectory()) return { content: [{ type: "text", text: readdirSync(file).sort().join("\n") }] };
		const lines = readFileSync(file, "utf8").split("\n");
		return { content: [{ type: "text", text: lines.slice(offset - 1, limit == null ? undefined : offset - 1 + limit).join("\n") }] };
	}
	if (name === "edit") {
		const original = readFileSync(file, "utf8");
		if (!original.includes(old_string)) throw new Error("Native text not found");
		content = original.replace(old_string, new_string);
	}
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, content);
	return { content: [{ type: "text", text: "Native write" }] };
}

function execute(pi, ctx, name, args) {
	return pi.tools.get(name).execute(`call-${name}`, args, undefined, undefined, ctx);
}

const text = (result) => result.content[0].text;

const cardInput = (title, mission) => ({ title, mission, guards: ["Finish"], checks: ["Verify"], review: false });

describe("host-omp integration", () => {
	test("DRY user input: policy retries create zero triage, keep baseline, and allow direct emit", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd, { hasUI: true }));
		const wired = wireExtension(pi, {}, { cwd, loadOmp, runSubprocess: () => new Promise(() => {}) });
		await pi.emit("session_start", {}, root);
		// Simulate OMP AGENT_START_POLICY_MAX_ATTEMPTS retrying before_agent_start when base systemPrompt changes.
		const attempt1 = await pi.emit("before_agent_start", { reason: "prompt", prompt: "fix bug", systemPrompt: ["base-v1"] }, root);
		const attempt2 = await pi.emit("before_agent_start", { reason: "prompt", prompt: "fix bug", systemPrompt: ["base-v2"] }, root);
		expect(attempt1.message.content).toContain("[Kanban baseline]");
		expect(attempt2.message.content).toContain("[Kanban baseline]");
		expect(wired.engine.station.snapshot().triage).toHaveLength(0);
		await pi.emit("agent_start", {}, root);
		// Committed turn clears staged baseline so the next turn does not repeat it.
		const nextTurn = await pi.emit("before_agent_start", { reason: "prompt", prompt: "fix bug", systemPrompt: ["base-v2"] }, root);
		expect(nextTurn.message.content).not.toContain("[Kanban baseline]");
		expect(nextTurn.message.content).toContain("简体中文");
		expect(wired.engine.station.snapshot().triage).toHaveLength(0);
		// Steward dispatches directly without consuming a redundant user triage item.
		const applied = await execute(pi, root, "kanban_triage_apply", { emit: [cardInput("Fix bug", "Patch root cause")] });
		expect(applied.isError).toBeUndefined();
		expect(text(applied)).toStartWith("emit:K-001");
		wired.engine.station.onPauseToggle("hard", "cleanup");
		await pi.emit("session_shutdown", {}, root);
	});
	test("unbound external subagents do not hijack Steward tools or shut down the main engine", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd, { hasUI: true }));
		const wired = wireExtension(pi, {}, { cwd, loadOmp });
		await pi.emit("session_start", {}, root);
		const extPi = createFakePi();
		wireExtension(extPi, {}, { cwd, loadOmp });
		const extCtx = attachTools(extPi, makeRootCtx(cwd, { hasUI: false }));
		extCtx.agent = { id: "native-scout-1", kind: "sub" };
		await extPi.emit("session_start", {}, extCtx);
		expect(await extPi.emit("tool_call", { toolName: "bash", input: {} }, extCtx)).toBeUndefined();
		expect(await extPi.emit("before_agent_start", { reason: "prompt", prompt: "scout task", systemPrompt: ["base"] }, extCtx)).toBeUndefined();
		await extPi.emit("session_shutdown", {}, extCtx);
		// Main Steward engine remains live in the shared process registry.
		expect(wired.registry.peekEngine(cwd)).toBe(wired.engine);
		await pi.emit("session_shutdown", {}, root);
	});
	test("goal continuation follows two real card wakes without affecting devops sessions", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const pending = [];
		const wired = wireExtension(pi, {}, { cwd, loadOmp, coalesceWakeMs: 0, runSubprocess: (opts) => new Promise((resolve) => pending.push({ opts, resolve })) });
		const root = makeRootCtx(cwd, { hasUI: true });
		const goal = { objective: "goal", tokenBudget: 123, status: "active", updatedAt: 1 };
		root.session.goalRuntime = { buildContinuationPrompt: () => "continuation" };
		const original = root.session.goalRuntime.buildContinuationPrompt;
		await pi.emit("session_start", {}, root);
		const wrapped = root.session.goalRuntime.buildContinuationPrompt;
		await pi.emit("session_start", {}, root);
		expect(root.session.goalRuntime.buildContinuationPrompt).toBe(wrapped);
		const devopsPi = createFakePi();
		wireExtension(devopsPi, {}, { cwd, loadOmp });
		const devops = makeRootCtx(cwd);
		devops.agent.id = "devops";
		devops.session.goalRuntime = { buildContinuationPrompt: original };
		wired.registry.bindAgent("devops", { role: "devops", cardId: "K-001", epoch: 1 });
		await devopsPi.emit("session_start", {}, devops);
		expect(devops.session.goalRuntime.buildContinuationPrompt).toBe(original);
		await pi.emit("before_agent_start", { prompt: "ordinary user prompt", systemPrompt: [] }, root);
		for (let cycle = 0; cycle < 2; cycle++) {
			const ids = wired.engine.station.snapshot().triage.map((item) => item.id);
			await pi.tools.get("kanban_triage_apply").execute(`apply-${cycle}`, { ...(ids.length ? { consume: ids } : {}), emit: [{ title: `Card ${cycle}`, mission: "Complete work", guards: ["Finish"], checks: ["Check"], review: false }] }, undefined, undefined, root);
			await pi.emit("agent_end", { messages: [] }, root);
			expect(root.session.goalRuntime.buildContinuationPrompt()).toBeUndefined();
			await untilStageReady(() => pending.length > 0);
			const job = pending.shift();
			const childPi = createFakePi();
			wireExtension(childPi, {}, { cwd, loadOmp });
			const child = attachTools(childPi, makeRootCtx(cwd));
			child.agent = { id: job.opts.id, kind: "sub" };
			await childPi.emit("session_start", {}, child);
			const { cardId } = wired.registry.bindingOf(job.opts.id);
			await execute(childPi, child, "write", { path: `kanban://${cardId}/devops/SKILL.md`, content: "done" });
			expect((await execute(childPi, child, "goal", { op: "complete" })).isError).toBeUndefined();
			await childPi.emit("session_shutdown", {}, child);
			job.resolve({ exitCode: 0, output: "done" });
			await Bun.sleep(30);
			expect(pi.wakeMessages.length).toBe(cycle + 1);
			expect(root.session.goalRuntime.buildContinuationPrompt()).toBeUndefined();
			await pi.emit("before_agent_start", { prompt: pi.wakeMessages[cycle].prompt, systemPrompt: [] }, root);
		}
		await pi.tools.get("kanban_triage_apply").execute("ack", { consume: wired.engine.station.snapshot().triage.map((item) => item.id), emit: [] }, undefined, undefined, root);
		await pi.emit("agent_end", { messages: [] }, root);
		expect(root.session.goalRuntime.buildContinuationPrompt()).toBe("continuation");
		expect(goal).toEqual({ objective: "goal", tokenBudget: 123, status: "active", updatedAt: 1 });
		await pi.emit("session_shutdown", {}, root);
		await Promise.resolve();
		expect(root.session.goalRuntime.buildContinuationPrompt).toBe(original);
	});

	test("filters live inventories by role and preserves native renderers and locks", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		const wired = wireExtension(pi, {}, { cwd, loadOmp });
		const originals = pi.builtIns.map((tool) => ({ tool, ...tool }));
		await pi.emit("session_start", {}, root);
		for (const name of ["ask", "goal", "report_issue", "think", "todo", "plugin_custom", "mcp__test__tool", "read", "edit", "write", "kanban_triage_apply", "kanban_cancel", "kanban_resurrect"]) {
			expect(pi.getActiveTools()).toContain(name);
		}
		for (const name of ["bash", "eval", "debug", "glob", "grep", "find", "lsp", "ast_grep", "ast_edit", "apply_patch", "security_scan", "github", "gitlab", "web_search", "task", "wait", "checkpoint", "rewind", "manage_skill", "memory_edit", "retain", "recall", "reflect", "learn", "kanban_propose", "kanban_verdict"]) {
			expect(pi.getActiveTools()).not.toContain(name);
			expect((await pi.emit("tool_call", { toolName: name, input: {} }, root)).block).toBe(true);
		}
		pi.tools.set("late_plugin", { name: "late_plugin" });
		await pi.emit("before_agent_start", { reason: "revive" }, root);
		expect(pi.getActiveTools()).toContain("late_plugin");
		pi.tools.set("mcp__late__tool", { name: "mcp__late__tool" });
		await pi.setActiveTools([...pi.getActiveTools(), "bash"]);
		await pi.emit("tool_call", { toolName: "ask", input: {} }, root);
		expect(pi.getActiveTools()).toContain("mcp__late__tool");
		expect(pi.getActiveTools()).not.toContain("bash");
		for (const name of ["read", "edit", "write"]) {
			const tool = pi.tools.get(name);
			expect(tool.description).toContain("kanban://");
			expect(tool.parameters).toBe(originals.find((entry) => entry.name === name).parameters);
			const args = { path: "local.txt" };
			expect((await pi.emit("tool_call", { toolName: name, input: args }, root)).block).toBe(true);
			expect((await execute(pi, root, name, args)).isError).toBe(true);
		}
		expect(text(await execute(pi, root, "read", { path: "kanban://" }))).toContain("# Kanban");
		const replacement = { ...originals[0], description: "replacement read" };
		pi.tools.set("read", replacement);
		await pi.emit("before_agent_start", { reason: "revive" }, root);
		expect(text(await execute(pi, root, "read", { path: "kanban://" }))).toContain("# Kanban");
		for (const { tool, name, renderCall, renderResult } of originals) {
			if (name !== "read") expect(pi.tools.get(name)).toBe(tool);
			expect(tool.renderCall).toBe(renderCall);
			expect(tool.renderResult).toBe(renderResult);
			expect(pi.registered).not.toContain(name);
		}
		await pi.emit("session_shutdown", {}, root);
		for (const { tool, execute, description, parameters } of originals) {
			expect(tool.execute).toBe(execute);
			expect(tool.description).toBe(description);
			expect(tool.parameters).toBe(parameters);
		}
		expect(replacement.description).toBe("replacement read");

		for (const role of ["devops", "qa"]) {
			const child = createFakePi();
			wireExtension(child, {}, { cwd, loadOmp });
			const ctx = attachTools(child, makeRootCtx(cwd));
			ctx.agent.id = role;
			wired.registry.bindAgent(role, { role, cardId: "K-001", epoch: 1 });
			const shellTools = ["bash", "eval"].map((name) => child.tools.get(name));
			const nativeExecutes = shellTools.map((tool) => tool.execute);
			await child.emit("session_start", {}, ctx);
			for (const name of ["read", "bash", "think", "plugin_custom", "mcp__test__tool", role === "devops" ? "goal" : "kanban_verdict"]) expect(child.getActiveTools()).toContain(name);
			for (const name of ["task", "kanban_triage_apply", "kanban_cancel", "kanban_resurrect", role === "devops" ? "kanban_verdict" : "goal"]) expect(child.getActiveTools()).not.toContain(name);
			expect((await child.emit("tool_call", { toolName: "kanban_resurrect", input: { id: "K-001", reason: "not allowed" } }, ctx)).block).toBe(true);
			for (const [index, tool] of shellTools.entries()) {
				expect(tool.execute).toBe(nativeExecutes[index]);
				expect(child.getActiveTools()).toContain(tool.name);
				expect(await child.emit("tool_call", { toolName: tool.name, input: {} }, ctx)).toBeUndefined();
			}
			const edit = child.tools.get("edit");
			const { execute: wrapped } = edit;
			await child.emit("before_agent_start", {}, ctx);
			expect(edit.execute).toBe(wrapped);
			const local = { path: "lock.txt" };
			const virtual = { path: "kanban://K-001" };
			expect(text(await execute(child, ctx, "read", { path: "kanban://" }))).toContain("# Kanban");
			if (role === "qa") for (const name of ["edit", "write"]) {
				expect((await child.emit("tool_call", { toolName: name, input: virtual }, ctx)).block).toBe(true);
				expect((await execute(child, ctx, name, virtual)).isError).toBe(true);
			}
			if (role === "devops") {
				const file = path.join(cwd, local.path);
				writeFileSync(file, "");
				ctx.native = async (_name, args) => {
					const before = readFileSync(file, "utf8");
					await Bun.sleep(5);
					writeFileSync(file, before + args.value);
				};
				await Promise.all([
					execute(child, ctx, "edit", { ...local, value: "A" }),
					execute(child, ctx, "write", { ...local, value: "B" }),
				]);
				expect(readFileSync(file, "utf8")).toBe("AB");
			} else {
				expect(child.getActiveTools()).toContain("edit");
				expect((await child.emit("tool_call", { toolName: "edit", input: local }, ctx)).block).toBe(true);
				expect((await execute(child, ctx, "edit", local)).isError).toBe(true);
			}
			await child.emit("session_shutdown", {}, ctx);
		}
	});

	test("role-owned native writes reject a forbidden operand before touching any file", async () => {
		const cwd = makeTempDir();
		const rootPi = createFakePi();
		const root = attachTools(rootPi, makeRootCtx(cwd));
		const wired = wireExtension(rootPi, {}, { cwd, loadOmp });
		await rootPi.emit("session_start", {}, root);
		const targets = ["K-001/SKILL.md", "K-001/devops/SKILL.md", "K-001/qa/SKILL.md", "K-002/qa/SKILL.md", "T-001/notes.md", "scratch.md"];
		for (const target of targets) await execute(rootPi, root, "write", { path: `kanban://${target}`, content: target });
		for (const role of ["devops", "qa"]) {
			const pi = createFakePi();
			wireExtension(pi, {}, { cwd, loadOmp });
			const ctx = attachTools(pi, makeRootCtx(cwd));
			ctx.agent = { id: role, kind: "sub" };
			wired.registry.bindAgent(role, { role, cardId: "K-001", epoch: 1 });
			await pi.emit("session_start", {}, ctx);
			const own = `K-001/${role}/SKILL.md`;
			const uri = `kanban://${own}`;
			for (const target of targets) {
				const path = `kanban://${target}`;
				expect(text(await execute(pi, ctx, "read", { path }))).toBe(target);
				if (target !== own) {
					expect((await execute(pi, ctx, "write", { path, content: "forbidden" })).isError).toBe(true);
					expect((await execute(pi, ctx, "edit", { path: uri, edits: [{ rename: path }] })).isError).toBe(true);
					expect((await execute(pi, ctx, "edit", { input: `*** Begin Patch\r\n[${uri}#abcd]\r\nMV "${path}"\r\n*** End Patch` })).isError).toBe(true);
				}
			}
			const roleDir = path.join(cwd, ".kanban", "cards", "K-001", role);
			symlinkSync("../SKILL.md", path.join(roleDir, "escape.md"));
			for (const suffix of ["escape.md", "%2e%2e/SKILL.md", "%2Fetc%2Fpasswd"]) {
				expect((await execute(pi, ctx, "write", { path: `kanban://K-001/${role}/${suffix}`, content: "denied" })).isError).toBe(true);
			}
			expect(text(await execute(pi, ctx, "read", { path: uri }))).toBe(own);
			if (role === "qa") expect((await pi.emit("tool_call", { toolName: "goal", input: { op: "get" } }, ctx)).block).toBe(true);
			await pi.emit("session_shutdown", {}, ctx);
		}
		await rootPi.emit("session_shutdown", {}, root);
	});

	test("DevOps cannot write Kanban documents through local aliases from a symlinked cwd", async () => {
		const temp = makeTempDir();
		const cwd = path.join(temp, "workspace");
		const real = path.join(temp, "real");
		const card = path.join(".kanban", "cards", "K-001");
		mkdirSync(path.join(real, card), { recursive: true });
		symlinkSync(real, cwd);
		const shared = path.join(card, "SKILL.md");
		const missing = path.join(card, "new.md");
		writeFileSync(path.join(real, shared), "Shared contract");
		symlinkSync(missing, path.join(real, "dangling.md"));
		symlinkSync(shared, path.join(real, "existing.md"));
		const pi = createFakePi();
		const ctx = attachTools(pi, makeRootCtx(cwd));
		ctx.agent = { id: "devops", kind: "sub" };
		const { registry } = wireExtension(pi, {}, { cwd, loadOmp });
		registry.bindAgent(ctx.agent.id, { role: "devops", cardId: "K-001", epoch: 1 });
		await pi.emit("session_start", {}, ctx);
		for (const file of [shared, path.join(cwd, shared), path.join(real, shared), "existing.md", "dangling.md"]) {
			expect(await execute(pi, ctx, "write", { path: file, content: "forbidden" })).toMatchObject({ isError: true });
		}
		expect(await execute(pi, ctx, "edit", { path: shared, old_string: "Shared", new_string: "Edited" })).toMatchObject({ isError: true });
		expect(readFileSync(path.join(real, shared), "utf8")).toBe("Shared contract");
		expect(existsSync(path.join(real, missing))).toBe(false);
		const repo = path.join(cwd, "repo.md");
		await execute(pi, ctx, "write", { path: repo, content: "allowed" });
		expect(readFileSync(repo, "utf8")).toBe("allowed");
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("delegates opaque Skill, triage, sibling and scratch files with native parameters", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		const { engine } = wireExtension(pi, {}, { cwd, loadOmp });
		await pi.emit("session_start", {}, root);
		engine.station.onPauseToggle("soft");
		const applied = await execute(pi, root, "kanban_triage_apply", { emit: [cardInput('Title: "quoted"', "Original mission")] });
		const uri = "kanban://" + applied.details.emitted[0].id;
		const call = (name, args) => execute(pi, root, name, args);
		const read = async (target, options) => text(await call("read", { path: target, ...options }));
		const write = (target, content) => call("write", { path: target, content });
		const doc = await read(uri);
		expect(doc).toStartWith('---\nname: K-001\ndescription: "Title: \\"quoted\\""');
		expect(doc).toBe(await read(uri + "/SKILL.md"));
		await write(uri + "/notes.md", "first\nsecond\n");
		await write(uri + "/sub/spec.md", "nested");
		await write("kanban://scratch.md", "scratch");
		await write("kanban://scratch.md", "overwrite");
		await write("kanban://T-999/sub/note.md", "triage note");
		expect(await read("kanban://T-999/sub/note.md")).toBe("triage note");
		expect(await read("kanban://scratch.md")).toBe("overwrite");
		expect(await read(uri + "/")).toBe("SKILL.md\nnotes.md\nsub");
		expect(await read(uri + "/notes.md", { offset: 2, limit: 1 })).toBe("second");
		await call("edit", { path: uri, old_string: doc.split("\n")[2], new_string: "description: >-\n  Updated directory summary" });
		expect(await read("kanban://index")).toContain("Updated directory summary");
		await pi.emit("session_compact", {}, root);
		const baseline = (await pi.emit("before_agent_start", { reason: "revive" }, root)).message.content;
		expect(baseline).toContain("Updated directory summary");
		expect(new TextEncoder().encode(baseline).length).toBeLessThan(2048);
		for (const raw of ["---\ndescription: [\n---\ncode()", '{"completely":"opaque"}']) {
			await write(uri, raw);
			expect(await read(uri)).toBe(raw);
			expect(await read("kanban://")).toContain('Title: "quoted"');
		}
		expect(engine.station.snapshot().cards).toHaveLength(1);
		expect(engine.station.cardView("K-001").card.mission).toBe("Original mission");
		await pi.emit("session_shutdown", {}, root);
	});

	test("rejects traversal, root writes, and escaping or dangling links", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		wireExtension(pi, {}, { cwd, loadOmp });
		await pi.emit("session_start", {}, root);
		const files = path.join(cwd, ".kanban", "files");
		mkdirSync(files);
		symlinkSync(cwd, path.join(files, "escape"));
		symlinkSync(path.join(cwd, "does-not-exist"), path.join(files, "dangling"));
		for (const suffix of ["", "index", "%69ndex", "../board.json", "%2e%2e/board.json", "/etc/passwd", "%2Fetc/passwd", "C:%5Cwindows", "escape/new/file", "dangling/new/file", "peer:fake/K-001"]) {
			const out = await execute(pi, root, "write", { path: "kanban://" + suffix, content: "forbidden" });
			expect(out.isError).toBe(true);
		}
		expect(existsSync(path.join(cwd, "new"))).toBe(false);
		await pi.emit("session_shutdown", {}, root);
	});

	test("fresh fallback sends live Skill bytes and new shared files", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		const runs = [];
		const { engine } = wireExtension(pi, {}, { cwd, loadOmp, runSubprocess: (opts) => new Promise((resolve) => runs.push({ opts, resolve })) });
		await pi.emit("session_start", {}, root);
		const result = await execute(pi, root, "kanban_triage_apply", { emit: [cardInput("Resumed file", "Original DevOps body")] });
		const [{ id }] = result.details.emitted;
		await untilStageReady(() => runs.length === 1);
		await execute(pi, root, "write", { path: `kanban://${id}`, content: '{"live":"Current DevOps body"}' });
		await execute(pi, root, "write", { path: `kanban://${id}/notes.md`, content: "New sibling note" });
		await execute(pi, root, "kanban_resurrect", { id, reason: "Refresh the contract" });
		expect(runs[0].opts.signal.aborted).toBe(true);
		runs[0].resolve({ exitCode: 1, aborted: true });
		await untilStageReady(() => runs.length === 2);
		const prompt = runs[1].opts.task;
		expect(prompt).toContain('{"live":"Current DevOps body"}');
		expect(prompt).toContain(`kanban://${id}/notes.md`);
		expect(prompt).toContain("New sibling note");
		expect(prompt).not.toContain("# Mission\nOriginal DevOps body");
		expect(engine.station.cardView(id).card.pendingFileChanges).toBeUndefined();
		engine.station.onPauseToggle("hard", "Test cleanup");
		runs[1].resolve({ exitCode: 1, aborted: true });
		await untilStageReady(() => engine.station.runningCount() === 0);
		await pi.emit("session_shutdown", {}, root);
	});

	test("fresh shared context excludes both role subtrees, unsafe files and over-budget contents", async () => {
		const cwd = makeTempDir();
		const storage = createKanbanStorage(cwd);
		const card = { entity: "K-001" };
		const dir = await storage.resolveFile(card);
		for (const [file, content] of [
			["SKILL.md", "contract"], ["z.txt", "last"], ["nested/a.txt", "nested"],
			["devops/SKILL.md", "delivery"], ["qa/SKILL.md", "verdict"],
			["large.txt", "a".repeat(65537)], ["opaque.bin", Buffer.from([255, 0, 1])],
		]) {
			const dest = path.join(dir, file);
			mkdirSync(path.dirname(dest), { recursive: true });
			writeFileSync(dest, content);
		}
		symlinkSync(cwd, path.join(dir, "escape"));
		const files = await storage.readSharedFiles(card.entity);
		expect(files.map(({ path, text }) => [path, text])).toEqual([
			["SKILL.md", "contract"], ["large.txt", undefined], ["nested/a.txt", "nested"], ["opaque.bin", undefined], ["z.txt", "last"],
		]);
	});

	test("dropping the native goal captures its outcome even after OMP erases the live goal", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		let job;
		const wired = wireExtension(pi, {}, { cwd, loadOmp, runSubprocess: (opts) => new Promise(resolve => { job = { opts, resolve }; }) });
		await pi.emit("session_start", {}, root);
		await execute(pi, root, "kanban_triage_apply", { emit: [cardInput("Blocked work", "No prerequisites")] });
		await untilStageReady(() => job);
		const childPi = createFakePi();
		const child = attachTools(childPi, makeRootCtx(cwd));
		child.agent = { id: job.opts.id, kind: "sub" };
		wireExtension(childPi, {}, { cwd, loadOmp });
		await childPi.emit("session_start", {}, child);
		const { cardId, epoch } = wired.registry.bindingOf(job.opts.id);
		const result = await execute(childPi, child, "goal", { op: "drop" });
		expect(result.details.goal.status).toBe("dropped");
		expect(child.session.getGoalModeState()).toBeUndefined();
		expect(wired.engine.station.cardView(cardId).card.column).toBe("blocked");
		expect(wired.engine.station.reconcileDevOpsGoal(cardId, epoch, "drop").code).toBe("CARD_STALE");
		expect(wired.engine.station.snapshot().triage.filter(item => item.fromCardId === cardId)).toHaveLength(1);
		job.resolve({ exitCode: 0 });
		await untilStageReady(() => !wired.engine.station.runningCount());
		await childPi.emit("session_shutdown", {}, child);
		await pi.emit("session_shutdown", {}, root);
	});

	test("migrates legacy Skill files on restart without clobbering opaque edits", async () => {
		const cwd = makeTempDir();
		const storage = createKanbanStorage(cwd);
		const base = { column: "done", mission: "Legacy contract", guards: ["Guard"], checks: ["Check"] };
		await storage.saveBoard(JSON.stringify({ version: 1, cards: [
			{ ...base, id: "K-001", title: "Already edited" },
			{ ...base, id: "K-002", title: "Needs migration" },
		], triage: [{ id: "T-001", title: "Legacy triage", kind: "side", body: "Legacy proposal" }] }));
		const existing = path.join(storage.paths.cardsDir, "K-001", "SKILL.md");
		mkdirSync(path.dirname(existing), { recursive: true });
		writeFileSync(existing, "opaque prior edit");
		for (let i = 0; i < 2; i++) {
			const pi = createFakePi();
			const ctx = attachTools(pi, makeRootCtx(cwd));
			wireExtension(pi, {}, { cwd, loadOmp });
			await pi.emit("session_start", {}, ctx);
			const read = async (target) => text(await execute(pi, ctx, "read", { path: target }));
			expect(await read("kanban://K-001")).toBe("opaque prior edit");
			expect(await read("kanban://K-002")).toContain("# Mission\nLegacy contract");
			expect(await read("kanban://T-001")).toContain("# Body\nLegacy proposal");
			await pi.emit("session_shutdown", {}, ctx);
		}
	});

	test("does not start a task when SKILL.md cannot be materialized", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		let runs = 0;
		const wired = wireExtension(pi, {}, { cwd, loadOmp, runSubprocess: async () => { runs++; return {}; } });
		await pi.emit("session_start", {}, root);
		mkdirSync(path.join(cwd, ".kanban", "cards", "K-001", "SKILL.md"), { recursive: true });
		await execute(pi, root, "kanban_triage_apply", { emit: [cardInput("Blocked file", "Should not run")] });
		await untilStageReady(() => wired.engine.station.cardView("K-001").card.column === "blocked");
		expect(runs).toBe(0);
		expect(wired.engine.station.cardView("K-001").card.report).toContain("SKILL.md is not a regular file");
		await pi.emit("session_shutdown", {}, root);
	});

	test("lifecycle resets inject one compact baseline", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const ctx = attachTools(pi, makeRootCtx(cwd));
		wireExtension(pi, {}, { cwd, loadOmp });
		await pi.emit("session_start", {}, ctx);
		let result = await pi.emit("before_agent_start", { reason: "revive" }, ctx);
		expect(result.message.content).toContain("[Kanban baseline]");
		expect(result.message.content.length).toBeLessThan(2048);
		expect((await pi.emit("before_agent_start", { reason: "revive" }, ctx)).message.content).not.toContain("[Kanban baseline]");
		for (const event of ["session_compact", "session_switch", "session_branch", "session_clear"]) {
			await pi.emit(event, {}, ctx);
			result = await pi.emit("before_agent_start", { reason: "revive" }, ctx);
			expect(result.message.content).toContain("[Kanban baseline]");
			expect((await pi.emit("before_agent_start", { reason: "revive" }, ctx)).message.content).not.toContain("[Kanban baseline]");
		}
		await pi.emit("session_shutdown", {}, ctx);
	});

	test.each([['qa', 'resurrect'], ['qa', 'cancel'], ['devops', 'resurrect'], ['devops', 'cancel']])(
		"fences a live %s session at %s even when native runner abort does not stop it", async (stage, action) => {
			const cwd = makeTempDir();
			const pi = createFakePi();
			const root = attachTools(pi, makeRootCtx(cwd));
			const runs = [];
			const wired = wireExtension(pi, {}, { cwd, loadOmp, runSubprocess: (opts) => new Promise((resolve) => runs.push({ opts, resolve })) });
			const { engine, registry } = wired;
			await pi.emit("session_start", {}, root);
			const station = engine.station;
			const makeChild = async ({ opts }) => {
				const host = createFakePi();
				wireExtension(host, {}, { cwd, loadOmp });
				const ctx = attachTools(host, makeRootCtx(cwd));
				ctx.agent = { id: opts.id, kind: "sub" };
				let stops = 0;
				ctx.session.abort = () => { stops++; };
				await host.emit("session_start", {}, ctx);
				await host.emit("before_agent_start", {}, ctx);
				await host.emit("agent_start", {}, ctx);
				return { host, ctx, get stops() { return stops; } };
			};
			const { emitted: [{ id }] } = (await execute(pi, root, "kanban_triage_apply", { emit: [{ ...cardInput("Target", "Original epoch"), review: true }] })).details;
			const { emitted: [{ id: other }] } = (await execute(pi, root, "kanban_triage_apply", { emit: [cardInput("Peer card", "Peer mission")] })).details;
			await untilStageReady(() => runs.length === 2);
			const targetDevOps = runs.find((run) => run.opts.id === id + "-devops");
			const peer = runs.find((run) => run.opts.id === other + "-devops");
			const depart = async ({ host, ctx }, role) => {
				expect((await execute(host, ctx, "write", { path: "kanban://" + id + "/" + role + "/SKILL.md", content: "Evidence" })).isError).toBeUndefined();
				const name = role === "qa" ? "kanban_verdict" : "goal";
				expect((await execute(host, ctx, name, role === "qa" ? { decision: "APPROVE" } : { op: "complete" })).isError).toBeUndefined();
			};
			if (stage === "qa") {
				await depart(await makeChild(targetDevOps), "devops");
				targetDevOps.resolve({ exitCode: 0 });
				await untilStageReady(() => runs.length === 3);
			}
			const run = stage === "qa" ? runs[2] : targetDevOps;
			const old = await makeChild(run);
			const { subscriberId, epoch } = registry.bindingOf(run.opts.id);
			expect(text(await execute(old.host, old.ctx, "read", { path: "kanban://" }))).toContain(other);
			expect(text(await execute(old.host, old.ctx, "read", { path: "kanban://" + other }))).toContain("Peer mission");
			engine.recordKanbanFileChange({ entity: other, file: "notes", before: "", after: "followed card" });
			expect(old.host.wakeMessages.at(-1)?.prompt).toContain("followed card");
			const count = old.host.wakeMessages.length;
			const pendingRead = Promise.withResolvers();
			const startedRead = Promise.withResolvers();
			old.ctx.native = () => { startedRead.resolve(); return pendingRead.promise; };
			const late = execute(old.host, old.ctx, "read", { path: "kanban://" + other });
			await startedRead.promise;
			const result = await execute(pi, root, "kanban_" + action, { id, reason: "Fence old epoch" });
			expect(result.isError).toBeUndefined();
			expect(run.opts.signal.aborted).toBe(true);
			expect(old.stops).toBe(1);
			expect(registry.bindingOf(run.opts.id)).toBeNull();
			pendingRead.resolve({ content: [{ type: "text", text: "late" }] });
			await late;
			engine.recordKanbanFileChange({ entity: other, file: "notes", before: "", after: "must not revive" });
			registry.broadcastDeltas(engine, [{ subscriberId, deltas: [{ entity: id, op: "updated", boardRevision: 100, changes: { column: "done" } }] }]);
			expect(engine.drainDeltas(subscriberId)).toEqual([]);
			expect(await old.host.emit("before_agent_start", {}, old.ctx)).toBeUndefined();
			expect(await old.host.emit("tool_call", { toolName: "bash", input: {} }, old.ctx)).toMatchObject({ block: true });
			expect(old.host.wakeMessages).toHaveLength(count);
			run.resolve({ exitCode: 1, aborted: true });
			if (action === "resurrect") {
				const newDevOpsIndex = stage === "qa" ? 3 : 2;
				await untilStageReady(() => runs.length > newDevOpsIndex);
				const replacementDevOps = runs[newDevOpsIndex];
				const replacementDevOpsChild = await makeChild(replacementDevOps);
				if (stage === "devops") expect(await old.host.emit("tool_call", { toolName: "read", input: {} }, old.ctx)).toMatchObject({ block: true });
				await depart(replacementDevOpsChild, "devops");
				replacementDevOps.resolve({ exitCode: 0 });
				await untilStageReady(() => runs.length > newDevOpsIndex + 1);
				const replacementQa = runs[newDevOpsIndex + 1];
				const replacementQaChild = await makeChild(replacementQa);
				if (stage === "qa") expect(await old.host.emit("tool_call", { toolName: "read", input: {} }, old.ctx)).toMatchObject({ block: true });
				await depart(replacementQaChild, "qa");
				replacementQa.resolve({ exitCode: 0 });
				expect(station.cardView(id).card).toMatchObject({ column: "done", epoch: expect.any(Number) });
				expect(station.cardView(id).card.epoch).toBeGreaterThan(epoch + 1);
			} else expect(station.cardView(id).card).toMatchObject({ column: "cancelled", epoch: epoch + 1 });
			expect(old.host.wakeMessages).toHaveLength(count);
			station.onPauseToggle("hard", "Test cleanup");
			peer.resolve({ exitCode: 1, aborted: true });
			await untilStageReady(() => station.runningCount() === 0);
			await pi.emit("session_shutdown", {}, root);
		},
	);

	test("steers subscribed tickets immediately and delivers proposal context to Steward without polling", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		const runs = [];
		const wired = wireExtension(pi, {}, { cwd, loadOmp, runSubprocess: (opts) => new Promise((resolve) => runs.push({ opts, resolve })) });
		await pi.emit("session_start", {}, root);
		await pi.emit("before_agent_start", { prompt: "Two independent tasks" }, root);
		const applied = await execute(pi, root, "kanban_triage_apply", { emit: [cardInput("A", "Initial mission"), cardInput("B", "Other mission")] });
		const [{ id: a }, { id: b }] = applied.details.emitted;
		await untilStageReady(() => runs.length === 2);
		const uri = `kanban://${a}`;
		await execute(pi, root, "edit", { path: uri, old_string: "Initial mission", new_string: "Startup revision" });
		const children = [];
		for (const [id, role] of [[a, "devops"], [b, "devops"], [a, "qa"]]) {
			const child = createFakePi();
			const ctx = attachTools(child, makeRootCtx(cwd));
			ctx.agent.id = `${id}-${role}`;
			if (role === "qa") {
				child.sendUserMessage = undefined;
				ctx.agent.steer = (message) => child.wakeMessages.push(message);
				wired.registry.bindAgent(ctx.agent.id, { role, cardId: id, epoch: 1 });
			}
			wireExtension(child, {}, { cwd, loadOmp });
			await child.emit("session_start", {}, ctx);
			const start = await child.emit("before_agent_start", {}, ctx);
			if (id === a && role === "devops") expect(start.message.content).toContain("kanban://" + a);
			children.push({ child, ctx });
		}
		const [one, two, qa] = children;
		const revised = await execute(pi, root, "edit", { path: uri, old_string: "Startup revision", new_string: "First revision" });
		expect(text(revised)).not.toContain("First revision");
		expect(one.child.wakeMessages[0].prompt).toContain("First revision");
		expect(one.child.wakeMessages[0].opts).toEqual({ deliverAs: "steer", attribution: "agent" });
		expect(qa.child.wakeMessages[0].content).toContain("First revision");
		expect(two.child.wakeMessages).toEqual([]);
		expect(text(await execute(two.child, two.ctx, "read", { path: uri }))).toContain("First revision");

		const proposal = await execute(one.child, one.ctx, "kanban_propose", { items: [{ title: "Request another revision", body: "Please amend the mission." }] });
		const sideId = text(proposal).slice("side:".length);
		expect(JSON.stringify(proposal)).not.toContain("amend the mission");
		const start = await pi.emit("before_agent_start", { reason: "revive" }, root);
		expect(start.message.content).toContain(sideId);
		expect((await pi.emit("before_agent_start", { reason: "revive" }, root)).message.content).not.toContain(sideId);
		expect(text(await execute(pi, root, "read", { path: `kanban://${sideId}` }))).toContain("Please amend the mission.");
		const amended = await execute(pi, root, "edit", { path: uri, old_string: "First revision", new_string: "Second revision" });
		expect(amended.isError).toBeUndefined();
		expect(one.child.wakeMessages[1].prompt).toContain("Second revision");
		expect(two.child.wakeMessages.map(({ prompt }) => prompt)).toEqual([expect.stringContaining("Second revision")]);
		const whole = await execute(pi, root, "read", { path: `kanban://${a}` });
		const written = await execute(pi, root, "write", { path: `kanban://${a}`, content: text(whole).replace("Second revision", "Third revision") });
		expect(written.isError).toBeUndefined();
		expect(JSON.stringify(written)).not.toContain("Third revision");
		expect(one.child.wakeMessages[2].prompt).toContain("Third revision");
		await execute(pi, root, "write", { path: `kanban://${a}/notes.md`, content: "Shared note" });
		expect(one.child.wakeMessages[3].prompt).toContain(`kanban://${a}/notes.md`);
		expect(one.child.wakeMessages[3].prompt).toContain("+Shared note");
		expect(two.child.wakeMessages[2].prompt).toContain("+Shared note");
		expect((await one.child.emit("before_agent_start", {}, one.ctx)).message.content).not.toContain("Shared note");
		expect((await execute(one.child, one.ctx, "goal", { op: "pause" })).details.goal.status).toBe("paused");
		expect(wired.engine.station.cardView(a).card.column).toBe("yielded");
		for (const { child, ctx } of children) await child.emit("session_shutdown", {}, ctx);
		await execute(pi, root, "edit", { path: uri, old_string: "Third revision", new_string: "Fourth revision" });
		expect(one.child.wakeMessages).toHaveLength(4);
		wired.engine.station.onPauseToggle("hard", "Test cleanup");
		for (const { resolve } of runs) resolve({ exitCode: 1, aborted: true });
		await pi.emit("session_shutdown", {}, root);
	});

	test("namespaces a second process's cards and rejects peer mutation", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		const activation = new URL("../../host-omp/src/activation/index.mjs", import.meta.url).href;
		const storage = new URL("../../host-omp/src/host/storage.mjs", import.meta.url).href;
		const child = spawn(process.execPath, ["--eval", `
			import { wireExtension } from ${JSON.stringify(activation)};
			import { createKanbanStorage } from ${JSON.stringify(storage)};
			const hooks = new Map();
			const host = { on: (name, fn) => hooks.set(name, [...(hooks.get(name) ?? []), fn]), registerTool() {}, getAllTools: () => [], setActiveTools() {}, sendUserMessage() {} };
			const ctx = { cwd: process.cwd(), agent: { id: "parent" } };
			const wired = wireExtension(host, {}, { cwd: ctx.cwd, loadOmp: async () => ({}), runSubprocess: async () => ({}) });
			const emit = async (name) => { for (const fn of hooks.get(name)) await fn({}, ctx); };
			await emit("session_start");
			const station = wired.engine.station;
			station.onPauseToggle("hard", "Peer test");
			station.onUserPrompt();
			const { id } = station.executeTriageApply({ emit:[{ title:"Peer card", mission:"Peer mission", guards:["Finish"], checks:["Verify"] }] }).emitted[0];
			const { ownerId } = wired.registry;
			const reader = createKanbanStorage(ctx.cwd);
			for (let i=0; i<100 && !(await reader.loadPeer(ownerId))?.cards.length; i++) await Bun.sleep(5);
			console.log(JSON.stringify({ ownerId, id }));
			for await (const _chunk of process.stdin) break;
			await emit("session_shutdown");`], { cwd, stdio: ["pipe", "pipe", "inherit"] });
		const exited = once(child, "exit");
		try {
			const [data] = await Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error("Peer exited before publishing its board"); })]);
			const { ownerId, id } = JSON.parse(data.toString());
			const wired = wireExtension(pi, {}, { cwd, loadOmp });
			await pi.emit("session_start", {}, root);
			const station = wired.engine.station;
			station.onPauseToggle("hard", "Local test");
			station.onUserPrompt();
			const local = await execute(pi, root, "kanban_triage_apply", { emit: [cardInput("Local card", "Local mission")] });
			const localUri = `kanban://${local.details.emitted[0].id}`;
			const peerUri = `kanban://peer:${ownerId}/${id}`;
			expect(ownerId).not.toBe(wired.registry.ownerId);
			const board = text(await execute(pi, root, "read", { path: "kanban://" }));
			expect(board).toContain(`${peerUri} todo — Peer card`);
			expect(localUri).toBe(`kanban://${id}`);
			expect(text(await execute(pi, root, "read", { path: localUri }))).toContain("Local mission");
			expect(text(await execute(pi, root, "read", { path: peerUri }))).toContain("Peer mission");
			expect(readFileSync(path.join(cwd, ".kanban", "cards", id, "SKILL.md"), "utf8")).toContain("Peer mission");
			expect(readFileSync(path.join(cwd, ".kanban", "owners", wired.registry.ownerId, "cards", id, "SKILL.md"), "utf8")).toContain("Local mission");
			for (const name of ["edit", "write"]) {
				const args = { path: peerUri, old_string: "Peer mission", new_string: "Mutated", content: "Mutated" };
				expect((await pi.emit("tool_call", { toolName: name, input: args }, root)).reason).toContain("read-only");
				expect(text(await execute(pi, root, name, args))).toContain("read-only");
			}
			child.stdin.end("shutdown\n");
			expect((await exited)[0]).toBe(0);
			expect(existsSync(path.join(cwd, ".kanban", "peers", `${ownerId}.json`))).toBe(false);
			expect(text(await execute(pi, root, "read", { path: "kanban://" }))).not.toContain(peerUri);
			await pi.emit("session_shutdown", {}, root);
		} finally {
			if (child.exitCode === null) child.kill();
			await exited;
		}
	});

	test.each(["compatible", "missing", "empty", "schema drift", "revival error"])("QA REVISE reopens the stable reviewer session only when safe (%s)", async (scenario) => {
		const cwd = makeTempDir();
		const parentFile = path.join(cwd, "parent.jsonl");
		const pi = createFakePi();
		const root = attachTools(pi, makeRootCtx(cwd));
		root.sessionManager = { getSessionFile: () => parentFile };
		const attempts = [];
		let devopsRound = 0;
		let qaRound = 0;
		let boardAtVerdict;
		let oldQaBytes;
		let wired;
		let cardDir;
		const writeEntry = (file, id, parentId, role, content) => appendFileSync(file, JSON.stringify({ type: "message", id, parentId, message: { role, content: [{ type: "text", text: content }] } }) + "\n");
		const child = async (input, message, followUp, beforePrompt) => {
			const childPi = createFakePi();
			wireExtension(childPi, {}, { cwd, loadOmp });
			const ctx = attachTools(childPi, makeRootCtx(cwd));
			ctx.agent = { id: input.id, kind: "sub" };
			ctx.session.model = { provider: "local", id: "model" };
			ctx.session.getEnabledToolNames = () => childPi.getActiveTools();
			ctx.session.getAllToolInfos = () => childPi.getAllTools();
			await childPi.emit("session_start", {}, ctx);
			const { role, cardId } = wired.registry.bindingOf(input.id);
			if (beforePrompt) {
				// Cold revival can replay lifecycle hooks before consuming the new message.
				await childPi.emit("agent_start", {}, ctx);
				if (role === "qa") expect(wired.engine.station.cardView(cardId).card.qaChronicleCursor.lastEntryId).toBe("dev-new-1");
				message = beforePrompt();
			}
			const file = path.join(input.artifactsDir, input.id + ".jsonl");
			if (!followUp) writeFileSync(file, JSON.stringify({ type: "session", id: input.id + "-" + qaRound }) + "\n", { flag: "wx" });
			if (role === "qa") {
				qaRound += 1;
				attempts.push({ id: input.id, followUp, message });
				writeEntry(file, "review-" + qaRound, qaRound === 2 && followUp ? "review-1" : null, "user", message);
			} else {
				devopsRound += 1;
				if (devopsRound === 2 && scenario === "schema drift") pi.tools.get("kanban_verdict").description += " drift";
				const n = devopsRound;
				writeEntry(file, "dev-user-" + n, n === 2 ? "dev-new-1" : null, "user", message);
				writeEntry(file, "dev-old-" + n, "dev-user-" + n, "assistant", "Earlier evidence " + n);
				writeEntry(file, "dev-new-" + n, "dev-old-" + n, "assistant", "Newest conclusion " + n);
			}
			await childPi.emit("agent_start", {}, ctx);
			await execute(childPi, ctx, "write", { path: "kanban://" + cardId + "/" + role + "/SKILL.md", content: role === "qa" ? "QA evidence" : "DevOps report " + devopsRound });
			if (role === "devops") await execute(childPi, ctx, "write", { path: "kanban://" + cardId + "/devops/proof.txt", content: "supporting file only" });
			const terminal = role === "qa" ? "kanban_verdict" : "goal";
			const result = await execute(childPi, ctx, terminal, role === "qa" ? { decision: qaRound === 1 ? "REVISE" : "APPROVE" } : { op: "complete" });
			if (result.isError) throw Error(text(result));
			if (role === "qa" && qaRound === 1) {
				oldQaBytes = readFileSync(file, "utf8");
				boardAtVerdict = JSON.parse(wired.engine.station.serializedBoard()).cards[0];
				writeFileSync(path.join(cardDir, "change.md"), "Updated shared material");
				writeFileSync(path.join(cardDir, "new.md"), "New shared material");
				rmSync(path.join(cardDir, "drop.md"));
				if (scenario === "missing") rmSync(file);
				if (scenario === "empty") writeFileSync(file, "");
			}
			await childPi.emit("session_shutdown", {}, ctx);
			return { exitCode: 0 };
		};
		let triedQaRevival = false;
		pi.pi = {
			VERSION: "19.4.1",
			async runSubagentFollowUpTurn(input) {
				if (input.id.endsWith("-qa")) {
					triedQaRevival = true;
					if (scenario === "revival error") throw Error("Revival failed before prompt");
				}
				return child(input, null, true, () => input.message);
			},
		};
		wired = wireExtension(pi, {}, { cwd, loadOmp, coalesceWakeMs: 0, runSubprocess: (input) => child(input, input.task, false) });
		await pi.emit("session_start", {}, root);
		const station = wired.engine.station;
		station.onPauseToggle("soft");
		const { id } = station.executeTriageApply({ emit: [{ ...cardInput("QA revival", "Full review contract"), review: true }] }).emitted[0];
		const storage = createKanbanStorage(cwd, wired.registry.ownerId);
		cardDir = await storage.resolveFile({ entity: id });
		mkdirSync(cardDir, { recursive: true });
		writeFileSync(path.join(cardDir, "keep.md"), "Unchanged shared material");
		writeFileSync(path.join(cardDir, "drop.md"), "Deleted shared material");
		writeFileSync(path.join(cardDir, "change.md"), "Old shared material");
		station.onPauseToggle("resume");
		await untilStageReady(() => station.runningCount() === 0);
		expect(station.cardView(id).card).toMatchObject({ column: "done", revisions: 1 });
		let persisted;
		for (let i = 0; i < 50; i += 1) {
			persisted = (await storage.loadBoard())?.cards?.[0];
			if (persisted?.column === "done") break;
			await Bun.sleep(2);
		}
		const restored = deserializeBoard(await storage.loadBoard(), { now: 1 }).state.cards[0];
		expect(restored.qaSessionRef).toEqual(persisted.qaSessionRef);
		expect(restored.qaContextManifest).toEqual(persisted.qaContextManifest);
		expect(restored.qaChronicleCursor).toEqual(persisted.qaChronicleCursor);
		const qaFile = path.join(cwd, "parent", id + "-qa.jsonl");
		expect(boardAtVerdict).toMatchObject({ column: "todo", qaSessionRef: { agentId: id + "-qa", sessionFile: qaFile, model: "local/model", effort: "off", compatibilityKey: expect.any(String) }, qaChronicleCursor: { lastEntryId: "dev-new-1", messageCount: 2 } });
		expect(boardAtVerdict.qaContextManifest["drop.md"]).toMatch(/^[a-f0-9]{64}$/);
		expect(persisted).toMatchObject({ column: "done", qaChronicleCursor: { lastEntryId: "dev-new-2", messageCount: 4 } });
		expect(Object.keys(persisted.qaContextManifest)).toEqual(["SKILL.md", "change.md", "keep.md", "new.md"]);
		const [first, second] = attempts;
		expect(first).toMatchObject({ followUp: false, id: id + "-qa" });
		expect(first.message).toContain("Newest conclusion 1\nEarlier evidence 1");
		expect(first.message).toContain("Unchanged shared material");
		expect(second.message).toContain("Newest conclusion 2\nEarlier evidence 2");
		for (const value of ["Updated shared material", "New shared material"]) expect(second.message).toContain(value);
		for (const message of [first.message, second.message]) {
			expect(message).not.toContain("DevOps report 1");
			expect(message).not.toContain("DevOps report 2");
			expect(message).not.toContain("devops/proof.txt");
		}
		expect(second.message).not.toContain("supporting file only");
		const prefixKept = readFileSync(qaFile, "utf8").startsWith(oldQaBytes);
		expect(triedQaRevival).toBe(["compatible", "revival error"].includes(scenario));
		if (scenario === "compatible") {
			expect(second.followUp).toBe(true);
			expect(prefixKept).toBe(true);
			for (const value of ["Unchanged shared material", "Earlier evidence 1", "Full review contract", "Old shared material"]) expect(second.message).not.toContain(value);
			expect(second.message).toContain("new since previous review");
			expect(second.message).toContain("Removed from the card: kanban://" + id + "/drop.md");
		} else {
			expect(second.followUp).toBe(false);
			expect(prefixKept).toBe(false);
			for (const value of ["Unchanged shared material", "Earlier evidence 1", "Full review contract"]) expect(second.message).toContain(value);
			expect(second.message).not.toContain("new since previous review");
		}
		await pi.emit("session_shutdown", {}, root);
	});

	test("runs end-to-end Steward -> DevOps -> QA -> Steward with disk persistence, logs, and runHold", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const observedBoardEvents = [];
		pi.events.on("kanban:board", (snap) => observedBoardEvents.push(snap));

		let wired = null;
		const runSubprocess = async (opts) => {
			const childPi = createFakePi();
			wireExtension(childPi, {}, { cwd, loadOmp });
			const childCtx = attachTools(childPi, makeRootCtx(cwd));
			childCtx.agent = { id: opts.id, kind: "sub" };
			const nativeGoal = childPi.tools.get("goal");
			const { execute: original, parameters, renderResult } = nativeGoal;
			await childPi.emit("session_start", {}, childCtx);
			expect(childPi.tools.get("goal")).toBe(nativeGoal);
			expect(nativeGoal.parameters).toBe(parameters);
			expect(nativeGoal.renderResult).toBe(renderResult);
			expect(nativeGoal.execute).not.toBe(original);
			expect(childPi.registered).not.toContain("goal");
			await childPi.emit("agent_start", {}, childCtx);
			const { cardId, role } = wired.registry.bindingOf(opts.id);
			const reportPath = `kanban://${cardId}/${role}/SKILL.md`;
			const call = (name, args) => execute(childPi, childCtx, name, args);
			const finish = async (name, args) => {
				const out = await call(name, args);
				expect(out.isError).toBeUndefined();
				opts.onToolResult({ tool: name, isError: false, text: text(out) });
				await new Promise(setImmediate);
				expect(opts.signal.aborted).toBe(true);
				await childPi.emit("session_shutdown", {}, childCtx);
				expect(nativeGoal.execute).toBe(original);
			};
			opts.onToolResult?.({ tool: "read", isError: false, text: "read src/a.mjs" });
			if (opts.agent.name === "kanban-devops") {
				expect(childCtx.session.getGoalModeState().goal.objective).toBe(opts.task);
				for (const content of [null, " \n"]) {
					if (content !== null) await call("write", { path: reportPath, content });
					const blocked = await call("goal", { op: "complete" });
					expect(blocked.details.code).toBe("INVALID_REPORT");
					expect(text(blocked)).toContain(reportPath);
					expect(childCtx.session.getGoalModeState().goal.status).toBe("active");
					expect(opts.signal.aborted).toBe(false);
				}
				await call("kanban_propose", { items: [{ title: "Minor doc nit", body: "Typo in README" }] });
				await call("write", { path: reportPath, content: "---\ndescription: Delivery summary\n---\nDraft" });
				await call("edit", { path: reportPath, old_string: "Draft", new_string: "Implemented fix" });
				await call("edit", { path: reportPath, old_string: "Implemented fix", new_string: "Implemented fix and checked boundaries." });
				await call("write", { path: `kanban://${cardId}/devops/nested/log.txt`, content: "verbose output" });
				await finish("goal", { op: "complete" });
				return { exitCode: 0, output: "devops done", aborted: opts.signal?.aborted };
			}
			expect(opts.agent.name).toBe("kanban-qa");
			// This stub has no transcript; QA still receives the card contract without a duplicated delivery.
			expect(opts.task).toContain("# Checks");
			expect(opts.task).not.toContain("Implemented fix and checked boundaries.");
			expect(opts.task).not.toContain(`kanban://${cardId}/devops/nested/log.txt`);
			expect(opts.task).not.toContain("verbose output");
			expect(childPi.tools.get("kanban_verdict").parameters.properties).toEqual({ decision: expect.objectContaining({ enum: ["APPROVE", "REVISE", "BLOCK"] }) });
			for (const content of [null, " \n"]) {
				if (content !== null) await call("write", { path: reportPath, content });
				const blocked = await call("kanban_verdict", { decision: "APPROVE" });
				expect(blocked.details.code).toBe("INVALID_REPORT");
				expect(text(blocked)).toContain(reportPath);
				expect(opts.signal.aborted).toBe(false);
			}
			await call("write", { path: reportPath, content: "---\ndescription: Review summary\n---\nDraft" });
			await call("edit", { path: reportPath, old_string: "Draft", new_string: "Independently verified." });
			await call("write", { path: `kanban://${cardId}/qa/evidence.txt`, content: "verbose QA output" });
			await finish("kanban_verdict", { decision: "APPROVE" });
			return { exitCode: 0, output: "approved", aborted: opts.signal?.aborted };
		};

		wired = wireExtension(pi, {}, { cwd, coalesceWakeMs: 0, runSubprocess });
		const rootCtx = attachTools(pi, makeRootCtx(cwd, { hasUI: false }));
		await pi.emit("session_start", { type: "session_start" }, rootCtx);

		// 1. User prompt enters before_agent_start -> zero duplicate user triage, Steward prompt injected.
		const startResult = await pi.emit(
			"before_agent_start",
			{ reason: "prompt", prompt: "Fix parser bug", systemPrompt: ["base"] },
			rootCtx,
		);
		expect(startResult.systemPrompt.length).toBe(2);
		expect(startResult.systemPrompt[1]).toContain("Steward = flatMap");
		expect(wired.engine.station.snapshot().triage).toHaveLength(0);
		expect(wired.runHold.isHeld()).toBe(false);

		// 2. Steward dispatches K-001 directly -> runHold arms while card runs.
		const applied = await pi.tools.get("kanban_triage_apply").execute("a1", {
			emit: [
				{
					title: "Fix parser bug",
					mission: "Handle empty quotes cleanly",
					guards: ["IF localized -> finish directly", "IF side bug -> kanban_propose"],
					checks: ["Run parseQuoted('\"\"') and assert non-crashing output"],
					review: true,
				},
			],
		}, undefined, undefined, rootCtx);
		expect(applied.isError).toBeUndefined();
		expect(wired.runHold.isHeld()).toBe(true);
		await pi.emit("agent_end", { messages: [] }, rootCtx);

		// Wait for async devops + qa tickets to finish and wake Steward.
		await untilStageReady(() => wired.engine.station.snapshot().counts.done === 1 && pi.wakeMessages.length > 0);

		expect(pi.wakeMessages.length).toBeGreaterThanOrEqual(1);
		const snapMid = wired.engine.station.snapshot();
		expect(snapMid.counts.done).toBe(1);
		// Triage now holds the side nit + the Approved report!
		expect(snapMid.triage.length).toBe(2);
		await pi.emit("before_agent_start", { prompt: pi.wakeMessages[0].prompt }, rootCtx);
		await pi.emit("agent_end", { messages: [] }, rootCtx);
		await untilStageReady(() => pi.wakeMessages.some(({ prompt }) => prompt.includes("Independently verified.")));
		const receipt = pi.wakeMessages.find(({ prompt }) => prompt.includes("Independently verified.")).prompt;
		expect(receipt).toContain("Implemented fix and checked boundaries.");
		expect(receipt).toContain("kanban://K-001/devops/nested/log.txt");
		expect(receipt).toContain("kanban://K-001/qa/evidence.txt");
		expect(receipt).not.toContain("verbose");
		const index = text(await execute(pi, rootCtx, "read", { path: "kanban://index" }));
		expect(index).toContain("kanban://K-001/devops/SKILL.md — Delivery summary");
		expect(index).toContain("kanban://K-001/qa/SKILL.md — Review summary");

		// 3. Steward wakes and consumes both triage items with emit: [] -> quiescence & runHold released!
		await pi.emit(
			"before_agent_start",
			{ reason: "prompt", prompt: pi.wakeMessages[0].prompt, systemPrompt: ["base"] },
			rootCtx,
		);
		const remaining = wired.engine.station.snapshot().triage.map((t) => t.id);
		await pi.tools.get("kanban_triage_apply").execute("a2", {
			consume: remaining,
			emit: [],
			note: "Dismiss nit; deliver verified fix to user",
		}, undefined, undefined, rootCtx);
		await pi.emit("agent_end", { messages: [] }, rootCtx);

		await Bun.sleep(20);
		expect(wired.engine.station.isActive()).toBe(false);
		expect(wired.runHold.isHeld()).toBe(false);
		expect(observedBoardEvents.length).toBeGreaterThan(0);

		// Verify atomic disk persistence + JSONL card execution log.
		const storage = createKanbanStorage(cwd);
		expect(existsSync(storage.paths.boardFile)).toBe(true);
		const persisted = JSON.parse(readFileSync(storage.paths.boardFile, "utf8"));
		expect(persisted.version).toBe(1);
		expect(persisted.cards[0].column).toBe("done");
		const logs = await storage.readCardLog("K-001");
		expect(logs.some((e) => e.type === "stage_start" && e.stage === "devops")).toBe(true);
		expect(logs.some((e) => e.type === "stage_start" && e.stage === "qa")).toBe(true);
		expect(logs.some((e) => e.type === "tool" && e.toolName === "read")).toBe(true);
	});

	test("Esc (ctx.abort) and /kanban-stop abort in-flight cards and return them to todo; slash commands work", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		let abortedInChild = false;
		let startedInChild = false;
		const runSubprocess = (opts) =>
			new Promise((resolve) => {
				startedInChild = true;
				opts.signal.addEventListener("abort", () => {
					abortedInChild = true;
					resolve({ exitCode: 1, output: "", aborted: true });
				});
			});

		const wired = wireExtension(pi, {}, { cwd, loadOmp, coalesceWakeMs: 0, runSubprocess });
		const rootCtx = makeRootCtx(cwd, { hasUI: true });
		await pi.emit("session_start", { type: "session_start" }, rootCtx);

		wired.engine.station.onUserPrompt();
		wired.engine.station.executeTriageApply({
			emit: [
				{
					title: "Long card",
					mission: "Run long work",
					guards: ["Finish directly"],
					checks: ["Verify output"],
				},
			],
		});
		expect(wired.engine.station.runningCount()).toBe(1);
		expect(rootCtx.mode.lines.get("herd3-kanban")).toContain("Run:1");
		await untilStageReady(() => startedInChild);

		// Native Esc triggers ctx.abort() -> hard stop!
		rootCtx.abort();
		await Bun.sleep(15);
		expect(abortedInChild).toBe(true);
		expect(rootCtx.aborted).toBe(true);
		expect(wired.engine.station.snapshot().globalPause).toBe(true);
		expect(wired.engine.station.snapshot().cards[0].column).toBe("todo");

		// Slash commands work cleanly.
		const boardText = pi.commands.get("kanban").handler("", rootCtx);
		expect(boardText).toContain("STOPPED");
		const pauseText = pi.commands.get("kanban-pause").handler("", rootCtx);
		expect(pauseText).toContain("soft-paused");
		const diagText = pi.commands.get("kanban-diag").handler("", rootCtx);
		expect(typeof diagText).toBe("string");
		await pi.emit("session_shutdown", {}, rootCtx);
		expect(rootCtx.mode.lines.size).toBe(0);
		expect(rootCtx.mode.preview).toBeUndefined();
	});
});
