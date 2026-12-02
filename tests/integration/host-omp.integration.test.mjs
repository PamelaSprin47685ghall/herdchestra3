// End-to-end host-omp integration tests:
//   - Role-based tool gating and native built-in WriteLock wrapping
//   - Virtual Kanban documents, subscriptions, and read-only peer boards
//   - Full lifecycle: User -> Steward flatMap -> DevOps -> QA APPROVE -> Steward ack -> quiescence
//   - Side-triage proposal + dismiss + parallel execution + manual fan-in
//   - Crash recovery from `.kanban/board.json` + JSONL `.kanban/cards/<id>.log`
//   - Esc / ctx.abort hard stop + `/kanban`, `/kanban-pause`, `/kanban-stop`, `/kanban-resume`, `/kanban-diag`

import { once } from "node:events";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createKanbanStorage } from "../../host-omp/src/host/storage.mjs";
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
	ctx.session.getToolByName = (name) => pi.tools.get(name);
	return ctx;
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
		expect(nextTurn.message).toBeUndefined();
		expect(wired.engine.station.snapshot().triage).toHaveLength(0);
		// Steward dispatches directly without consuming a redundant user triage item.
		expect(pi.tools.get("kanban_finish").description).toContain('goal({ op: "complete" })');
		expect(pi.tools.get("kanban_finish").description).toContain('goal({ op: "drop" })');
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
			const child = { cwd, agent: { id: job.opts.id, kind: "sub" } };
			const session = makeRootCtx(cwd).session;
			await wired.registry.bindingOf(job.opts.id).onContract([], session);
			await session.goalRuntime.completeGoalFromTool();
			await pi.tools.get("kanban_finish").execute("finish", { status: "done", report: "done" }, undefined, undefined, child);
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
		for (const name of ["bash", "eval", "debug", "glob", "grep", "find", "lsp", "ast_grep", "ast_edit", "apply_patch", "security_scan", "github", "gitlab", "web_search", "task", "wait", "checkpoint", "rewind", "manage_skill", "memory_edit", "retain", "recall", "reflect", "learn", "kanban_propose", "kanban_finish", "kanban_verdict"]) {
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
			expect(tool.description).toMatch(/kanban:\/\/.*only/);
			expect(tool.parameters.properties.path.description).toMatch(/kanban:\/\/.*only/);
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
			for (const name of ["read", "bash", "think", "plugin_custom", "mcp__test__tool", role === "devops" ? "kanban_finish" : "kanban_verdict"]) expect(child.getActiveTools()).toContain(name);
			for (const name of ["task", "kanban_triage_apply", "kanban_cancel", "kanban_resurrect", role === "devops" ? "kanban_verdict" : "kanban_finish"]) expect(child.getActiveTools()).not.toContain(name);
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
			for (const name of ["edit", "write"]) {
				expect((await child.emit("tool_call", { toolName: name, input: virtual }, ctx)).reason).toContain("kanban_propose");
				expect(text(await execute(child, ctx, name, virtual))).toContain("kanban_propose");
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
				expect(child.getActiveTools()).not.toContain("edit");
				expect((await child.emit("tool_call", { toolName: "edit", input: local }, ctx)).block).toBe(true);
				expect((await execute(child, ctx, "edit", local)).isError).toBe(true);
			}
			await child.emit("session_shutdown", {}, ctx);
		}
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
		expect((await pi.emit("before_agent_start", { reason: "revive" }, ctx)).message).toBeUndefined();
		for (const event of ["session_compact", "session_switch", "session_branch", "session_clear"]) {
			await pi.emit(event, {}, ctx);
			result = await pi.emit("before_agent_start", { reason: "revive" }, ctx);
			expect(result.message.content).toContain("[Kanban baseline]");
			expect((await pi.emit("before_agent_start", { reason: "revive" }, ctx)).message).toBeUndefined();
		}
		await pi.emit("session_shutdown", {}, ctx);
	});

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
		const uri = `kanban://${a}#mission`;
		await execute(pi, root, "edit", { path: uri, oldText: "Initial mission", newText: "Startup revision" });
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
		const revised = await execute(pi, root, "edit", { path: uri, oldText: "Startup revision", newText: "First revision" });
		expect(text(revised)).not.toContain("First revision");
		expect(one.child.wakeMessages[0].prompt).toContain("First revision");
		expect(one.child.wakeMessages[0].opts).toEqual({ deliverAs: "steer", attribution: "agent" });
		expect(qa.child.wakeMessages[0].content).toContain("First revision");
		expect(two.child.wakeMessages).toEqual([]);
		expect(text(await execute(two.child, two.ctx, "read", { path: uri }))).toBe("First revision");

		// sendUserMessage has queued the delta, but DevOps is still acting on its old turn.
		await one.ctx.session.goalRuntime.dropGoal();
		const stale = await execute(one.child, one.ctx, "kanban_finish", { status: "yield", report: "Blocked on the initial mission" });
		expect(stale.details.code).toBe("CONTRACT_CHANGED");
		expect(runs.find(({ opts }) => opts.id === one.ctx.agent.id).opts.signal.aborted).toBe(false);
		expect(wired.engine.station.snapshot().triage).toHaveLength(0);

		const proposal = await execute(one.child, one.ctx, "kanban_propose", { items: [{ title: "Request another revision", body: "Please amend the mission." }] });
		const sideId = text(proposal).slice("side:".length);
		expect(JSON.stringify(proposal)).not.toContain("amend the mission");
		const start = await pi.emit("before_agent_start", { reason: "revive" }, root);
		expect(start.message.content).toContain(sideId);
		expect((await pi.emit("before_agent_start", { reason: "revive" }, root)).message).toBeUndefined();
		expect(text(await execute(pi, root, "read", { path: `kanban://${sideId}#body` }))).toBe("Please amend the mission.");
		const amended = await execute(pi, root, "edit", { path: uri, oldText: "First revision", newText: "Second revision" });
		expect(amended.isError).toBeUndefined();
		expect(one.child.wakeMessages[1].prompt).toContain("Second revision");
		expect(two.child.wakeMessages.map(({ prompt }) => prompt)).toEqual([expect.stringContaining("Second revision")]);
		const whole = await execute(pi, root, "read", { path: `kanban://${a}` });
		const written = await execute(pi, root, "write", { path: `kanban://${a}`, content: text(whole).replace("Second revision", "Third revision"), baseRevision: whole.details.revision });
		expect(written.isError).toBeUndefined();
		expect(JSON.stringify(written)).not.toContain("Third revision");
		expect(one.child.wakeMessages[2].prompt).toContain("Third revision");
		expect(await one.child.emit("before_agent_start", {}, one.ctx)).toBeUndefined();
		for (const { child, ctx } of children) await child.emit("session_shutdown", {}, ctx);
		await execute(pi, root, "edit", { path: uri, oldText: "Third revision", newText: "Fourth revision" });
		expect(one.child.wakeMessages).toHaveLength(3);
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
			expect(text(await execute(pi, root, "read", { path: `${localUri}#mission` }))).toBe("Local mission");
			expect(text(await execute(pi, root, "read", { path: `${peerUri}#mission` }))).toBe("Peer mission");
			for (const name of ["edit", "write"]) {
				const args = { path: peerUri, oldText: "Peer mission", newText: "Mutated", content: "Mutated" };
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

	test("runs end-to-end Steward -> DevOps -> QA -> Steward with disk persistence, logs, and runHold", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const observedBoardEvents = [];
		pi.events.on("kanban:board", (snap) => observedBoardEvents.push(snap));

		let wired = null;
		const runSubprocess = async (opts) => {
			const childCtx = { cwd, agent: { id: opts.id, kind: "sub" } };
			opts.onToolResult?.({ toolName: "read", isError: false, text: "read src/a.mjs" });
			if (opts.agent.name === "kanban-devops") {
				const session = makeRootCtx(cwd).session;
				await wired.registry.bindingOf(opts.id).onContract([], session);
				expect(session.getGoalModeState().goal.objective).toBe(opts.task);
				const blocked = await pi.tools.get("kanban_finish").execute("early", { status: "done", report: "too early" }, undefined, undefined, childCtx);
				expect(blocked.details.code).toBe("GOAL_NOT_ENDED");
				expect(text(blocked)).toContain('goal({ op: "complete" })');
				expect(opts.signal.aborted).toBe(false);
				expect(wired.engine.station.cardView(wired.registry.bindingOf(opts.id).cardId).card.column).toBe("in-progress");
				await pi.tools.get("kanban_propose").execute("p1", {
					items: [{ title: "Minor doc nit", body: "Typo in README" }],
				}, undefined, undefined, childCtx);
				await session.goalRuntime.completeGoalFromTool();
				await pi.tools.get("kanban_finish").execute("f1", {
					status: "done",
					report: "Implemented fix and manually verified boundary cases.",
				}, undefined, undefined, childCtx);
				return { exitCode: 0, output: "devops done", aborted: opts.signal?.aborted };
			}
			expect(opts.agent.name).toBe("kanban-qa");
			// Clean-eyes QA must NOT receive devops history, only card contract.
			expect(opts.task).toContain("AI Manual Checks");
			await pi.tools.get("kanban_verdict").execute("v1", {
				decision: "APPROVE",
				report: "Independently reproduced and verified all manual checks.",
			}, undefined, undefined, childCtx);
			return { exitCode: 0, output: "approved", aborted: opts.signal?.aborted };
		};

		wired = wireExtension(pi, {}, { cwd, coalesceWakeMs: 0, runSubprocess });
		const rootCtx = makeRootCtx(cwd, { hasUI: false });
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
		await Bun.sleep(40);

		expect(pi.wakeMessages.length).toBeGreaterThanOrEqual(1);
		const snapMid = wired.engine.station.snapshot();
		expect(snapMid.counts.done).toBe(1);
		// Triage now holds the side nit + the Approved report!
		expect(snapMid.triage.length).toBe(2);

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
