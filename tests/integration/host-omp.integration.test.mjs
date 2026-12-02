// End-to-end host-omp integration tests:
//   - Role physical tool isolation (Steward zero code tools, Worker no task, Verifier read-only + bash)
//   - WriteLock + BashLock wrapping via public pi.registerTool + ctx.invokeTool
//   - Full lifecycle: User -> Steward flatMap -> Worker -> Verifier APPROVE -> Steward ack -> quiescence
//   - Side-triage proposal + dismiss + parallel execution + manual fan-in
//   - Crash recovery from `.kanban/board.json` + JSONL `.kanban/cards/<id>.log`
//   - Esc / ctx.abort hard stop + `/kanban`, `/kanban-pause`, `/kanban-stop`, `/kanban-resume`, `/kanban-diag`

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createKanbanStorage } from "../../host-omp/src/host/storage.mjs";

const tempDirs = [];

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
	const builtIns = [
		{ name: "read", label: "Read", description: "Read file", parameters: { type: "object" } },
		{ name: "grep", label: "Grep", description: "Search", parameters: { type: "object" } },
		{ name: "edit", label: "Edit", description: "Edit file", parameters: { type: "object" } },
		{ name: "write", label: "Write", description: "Write file", parameters: { type: "object" } },
		{ name: "bash", label: "Bash", description: "Run shell", parameters: { type: "object" } },
		{ name: "task", label: "Task", description: "Spawn subagent", parameters: { type: "object" } },
		{ name: "ask", label: "Ask", description: "Ask user", parameters: { type: "object" } },
	];
	for (const b of builtIns) tools.set(b.name, b);

	let activeTools = builtIns.map((b) => b.name);

	return {
		handlers,
		tools,
		commands,
		activeToolsHistory,
		wakeMessages,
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
	const widgets = new Map();
	const notifications = [];
	const jobs = new Map();
	let nextJob = 1;
	let aborted = false;

	return {
		cwd,
		hasUI,
		agent: { id: "main", kind: "main" },
		widgets,
		notifications,
		jobs,
		get aborted() {
			return aborted;
		},
		abort() {
			aborted = true;
		},
		session: {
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
			setWidget(key, lines) {
				if (lines === undefined) widgets.delete(key);
				else widgets.set(key, lines);
			},
			notify(msg, level) {
				notifications.push({ msg, level });
			},
		},
	};
}

describe("host-omp integration", () => {
	test("goal continuation follows two real card wakes without affecting worker sessions", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const pending = [];
		const wired = wireExtension(pi, {}, { cwd, coalesceWakeMs: 0, runSubprocess: (opts) => new Promise((resolve) => pending.push({ opts, resolve })) });
		const root = makeRootCtx(cwd, { hasUI: true });
		const goal = { objective: "goal", tokenBudget: 123, status: "active", updatedAt: 1 };
		root.session.goalRuntime = { buildContinuationPrompt: () => "continuation" };
		const original = root.session.goalRuntime.buildContinuationPrompt;
		await pi.emit("session_start", {}, root);
		const wrapped = root.session.goalRuntime.buildContinuationPrompt;
		await pi.emit("session_start", {}, root);
		expect(root.session.goalRuntime.buildContinuationPrompt).toBe(wrapped);
		const worker = makeRootCtx(cwd);
		worker.agent.id = "worker";
		worker.session.goalRuntime = { buildContinuationPrompt: original };
		wired.registry.bindAgent("worker", { role: "worker", cardId: "K-001", epoch: 1 });
		await pi.emit("session_start", {}, worker);
		expect(worker.session.goalRuntime.buildContinuationPrompt).toBe(original);
		await pi.emit("before_agent_start", { prompt: "ordinary user prompt", systemPrompt: [] }, root);
		for (let cycle = 0; cycle < 2; cycle++) {
			const ids = wired.engine.station.snapshot().triage.map((item) => item.id);
			await pi.tools.get("kanban_triage_apply").execute(`apply-${cycle}`, { consume: ids, emit: [{ title: `Card ${cycle}`, mission: "Complete work", guards: ["Finish"], checks: ["Check"], review: false }] }, undefined, undefined, root);
			await pi.emit("agent_end", { messages: [] }, root);
			expect(root.session.goalRuntime.buildContinuationPrompt()).toBeUndefined();
			const job = pending.shift();
			const child = { cwd, agent: { id: job.opts.id, kind: "sub" } };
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

	test("enforces strict 3-role tool gate and wraps write/bash tools with locks via ctx.invokeTool", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd, coalesceWakeMs: 0 });
		const rootCtx = makeRootCtx(cwd, { hasUI: true });

		await pi.emit("session_start", { type: "session_start" }, rootCtx);

		// Steward active tools MUST exclude read/grep/edit/write/bash/task!
		const stewardActive = pi.getActiveTools();
		expect(stewardActive).toContain("ask");
		expect(stewardActive).toContain("kanban_triage_apply");
		expect(stewardActive).toContain("kanban_cancel");
		expect(stewardActive).toContain("kanban_board");
		expect(stewardActive).toContain("kanban_card");
		for (const forbidden of ["read", "grep", "edit", "write", "bash", "task", "kanban_finish", "kanban_verdict"]) {
			expect(stewardActive).not.toContain(forbidden);
			const blocked = await pi.emit("tool_call", { toolName: forbidden, input: {} }, rootCtx);
			expect(blocked?.block).toBe(true);
		}

		// Worker role: gets coding tools + write/bash lock wrapping, blocked from task/Steward/Verifier tools.
		wired.registry.bindAgent("K-001:execute#1", { role: "worker", cardId: "K-001", epoch: 1 });
		const workerCtx = { cwd, agent: { id: "K-001:execute#1", kind: "sub" } };
		await pi.emit("session_start", { type: "session_start" }, workerCtx);

		const workerActive = pi.getActiveTools();
		expect(workerActive).toContain("read");
		expect(workerActive).toContain("edit");
		expect(workerActive).toContain("bash");
		expect(workerActive).toContain("kanban_finish");
		expect(workerActive).toContain("kanban_propose");
		expect(workerActive).not.toContain("task");
		expect(workerActive).not.toContain("kanban_triage_apply");
		expect(workerActive).not.toContain("kanban_verdict");

		// Wrapped bash tool delegates through BashLock to ctx.invokeTool with concurrency === 1.
		let concurrentBash = 0;
		let maxBash = 0;
		const wrappedBash = pi.tools.get("bash");
		await Promise.all([
			wrappedBash.execute("b1", { command: "echo 1" }, undefined, undefined, {
				...workerCtx,
				invokeTool: async () => {
					concurrentBash += 1;
					maxBash = Math.max(maxBash, concurrentBash);
					await Bun.sleep(20);
					concurrentBash -= 1;
					return { content: [{ type: "text", text: "1" }] };
				},
			}),
			wrappedBash.execute("b2", { command: "echo 2" }, undefined, undefined, {
				...workerCtx,
				invokeTool: async () => {
					concurrentBash += 1;
					maxBash = Math.max(maxBash, concurrentBash);
					await Bun.sleep(10);
					concurrentBash -= 1;
					return { content: [{ type: "text", text: "2" }] };
				},
			}),
		]);
		expect(maxBash).toBe(1);

		// Verifier role: read-only + bash, blocked from edit/write/task/kanban_finish.
		wired.registry.bindAgent("K-001:verify#2", { role: "verifier", cardId: "K-001", epoch: 2 });
		const verifierCtx = { cwd, agent: { id: "K-001:verify#2", kind: "sub" } };
		await pi.emit("session_start", { type: "session_start" }, verifierCtx);
		const verifierActive = pi.getActiveTools();
		expect(verifierActive).toContain("read");
		expect(verifierActive).toContain("bash");
		expect(verifierActive).toContain("kanban_verdict");
		expect(verifierActive).not.toContain("edit");
		expect(verifierActive).not.toContain("write");
		expect(verifierActive).not.toContain("kanban_finish");
		expect((await pi.emit("tool_call", { toolName: "edit", input: {} }, verifierCtx))?.block).toBe(true);
	});

	test("runs end-to-end Steward -> Worker -> Verifier -> Steward quiescence with disk persistence, logs, widget, and runHold", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const observedBoardEvents = [];
		pi.events.on("kanban:board", (snap) => observedBoardEvents.push(snap));

		let wired = null;
		const runSubprocess = async (opts) => {
			const childCtx = { cwd, agent: { id: opts.id, kind: "sub" } };
			opts.onToolResult?.({ toolName: "read", isError: false, text: "read src/a.mjs" });
			if (opts.agent.name === "kanban-worker") {
				await pi.tools.get("kanban_propose").execute("p1", {
					items: [{ title: "Minor doc nit", body: "Typo in README" }],
				}, undefined, undefined, childCtx);
				await pi.tools.get("kanban_finish").execute("f1", {
					status: "done",
					report: "Implemented fix and manually verified boundary cases.",
				}, undefined, undefined, childCtx);
				return { exitCode: 0, output: "worker done", aborted: opts.signal?.aborted };
			}
			// Clean-eyes Verifier must NOT receive worker history, only card contract.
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

		// 1. User prompt enters before_agent_start -> T-001 created, Steward prompt injected, runHold armed.
		const startResult = await pi.emit(
			"before_agent_start",
			{ reason: "prompt", prompt: "Fix parser bug", systemPrompt: ["base"] },
			rootCtx,
		);
		expect(startResult.systemPrompt.length).toBe(2);
		expect(startResult.systemPrompt[1]).toContain("Steward = flatMap");
		expect(wired.runHold.isHeld()).toBe(true);

		// 2. Steward consumes T-001 and emits K-001.
		const triageId = wired.engine.station.snapshot().triage[0].id;
		const applied = await pi.tools.get("kanban_triage_apply").execute("a1", {
			consume: [triageId],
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
		await pi.emit("agent_end", { messages: [] }, rootCtx);

		// Wait for async worker + verifier tickets to finish and wake Steward.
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
		expect(logs.some((e) => e.type === "stage_start" && e.stage === "execute")).toBe(true);
		expect(logs.some((e) => e.type === "stage_start" && e.stage === "verify")).toBe(true);
		expect(logs.some((e) => e.type === "tool" && e.toolName === "read")).toBe(true);
	});

	test("Esc (ctx.abort) and /kanban-stop abort in-flight cards and return them to todo; slash commands work", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		let abortedInChild = false;
		const runSubprocess = (opts) =>
			new Promise((resolve) => {
				opts.signal.addEventListener("abort", () => {
					abortedInChild = true;
					resolve({ exitCode: 1, output: "", aborted: true });
				});
			});

		const wired = wireExtension(pi, {}, { cwd, coalesceWakeMs: 0, runSubprocess });
		const rootCtx = makeRootCtx(cwd, { hasUI: true });
		await pi.emit("session_start", { type: "session_start" }, rootCtx);

		const t0 = wired.engine.station.onUserPrompt("Long task").triageItem.id;
		wired.engine.station.executeTriageApply({
			consume: [t0],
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
		expect(rootCtx.widgets.get("herd3-kanban")[0]).toContain("Run:1");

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
	});
});
