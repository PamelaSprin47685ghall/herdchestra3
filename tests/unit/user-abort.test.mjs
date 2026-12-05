import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";

const tempDirs = [];
function makeTempDir() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "herd3-esc-"));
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
	const wakeMessages = [];
	const builtIns = ["read", "write", "edit", "bash", "ask", "todo", "goal"].map((name) => ({
		name,
		sourceInfo: { source: "builtin" },
		description: `Native ${name}`,
		parameters: { type: "object", properties: { path: { type: "string" } } },
		execute: () => ({ content: [{ type: "text", text: "ok" }] }),
	}));
	for (const tool of builtIns) tools.set(tool.name, tool);
	let activeTools = builtIns.map((t) => t.name);
	return {
		handlers,
		tools,
		wakeMessages,
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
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
		registerCommand() {},
		getAllTools: () => [...tools.values()],
		getActiveTools: () => activeTools,
		async setActiveTools(names) {
			activeTools = [...names];
		},
		async sendUserMessage(prompt, opts) {
			wakeMessages.push({ prompt, opts });
		},
		events: { on: () => () => {}, emit() {} },
	};
}

function createJournalManager(cwd) {
	const entries = [];
	return {
		getSessionId: () => "root-session",
		getLeafId: () => `leaf-${entries.length}`,
		getRecordedCwd: () => cwd,
		getBranch: () => entries,
		getEntries: () => entries,
		appendCustomEntry(customType, data) {
			entries.push({ type: "custom", customType, data });
			return `e-${entries.length}`;
		},
	};
}

describe("Esc / user abort capture", () => {
	test("AgentSession.prototype.abort stops running Workers, clears Steward queues, releases runHold, isolates Worker aborts, and resumes on next user prompt", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const manager = createJournalManager(cwd);
		const queueClears = [];
		const workerSignals = [];
		const workerResolvers = [];
		let onWorkerStarted = null;

		class FakeAgentSession {
			constructor(sessionManager) {
				this.sessionManager = sessionManager;
				this.agent = {
					clearAllQueues: () => queueClears.push("agent"),
				};
			}
			clearQueue() {
				queueClears.push("session");
			}
			async abort() {
				return "native-aborted";
			}
		}
		const originalAbort = FakeAgentSession.prototype.abort;

		const stewardSession = new FakeAgentSession(manager);
		const unrelatedWorkerSession = new FakeAgentSession({ getSessionId: () => "worker-session" });

		const wired = wireExtension(pi, {}, {
			cwd,
			coalesceWakeMs: 5,
			loadOmp: async () => ({ AgentSession: FakeAgentSession }),
			runSubprocess(spec) {
				workerSignals.push(spec.signal);
				const deferred = Promise.withResolvers();
				workerResolvers.push(deferred);
				onWorkerStarted?.();
				spec.signal.addEventListener(
					"abort",
					() => deferred.resolve({ exitCode: 1, aborted: true, output: "" }),
					{ once: true },
				);
				return deferred.promise;
			},
		});

		const rootCtx = {
			cwd,
			hasUI: true,
			session: stewardSession,
			sessionManager: manager,
		};

		await pi.emit("session_start", {}, rootCtx);

		// Create F-001 -> T-001 and dispatch W-001
		const input1 = await pi.emit("input", { type: "input", text: "Run long job." }, rootCtx);
		await pi.emit("before_agent_start", { prompt: input1.text, systemPrompt: [] }, rootCtx);
		await pi.tools.get("write").execute("w1", { path: "todo://new:a/key", content: "Run long job." }, undefined, undefined, rootCtx);
		await pi.tools.get("write").execute("w2", { path: "todo://new:a/value", content: "Finish long job" }, undefined, undefined, rootCtx);
		const started1 = Promise.withResolvers();
		onWorkerStarted = started1.resolve;
		await pi.tools.get("todo_dispatch").execute("d1", { todos: ["T-001"] }, undefined, undefined, rootCtx);
		await pi.emit("agent_end", { messages: [] }, rootCtx);
		await started1.promise;

		expect(workerSignals).toHaveLength(1);
		expect(workerSignals[0].aborted).toBe(false);
		expect(wired.runHold.isHeld()).toBe(true);

		// Aborting an unrelated Worker AgentSession must NOT trigger global user pause!
		await unrelatedWorkerSession.abort();
		expect(wired.engine.station.snapshot().globalPause).toBe(false);
		expect(workerSignals[0].aborted).toBe(false);

		// Pressing Esc in TUI calls root stewardSession.abort() directly (NOT ctx.abort())
		const abortRet = await stewardSession.abort();
		expect(abortRet).toBe("native-aborted");

		expect(workerSignals[0].aborted).toBe(true);
		expect(queueClears).toEqual(["agent", "session"]);
		expect(wired.runHold.isHeld()).toBe(false);

		await Bun.sleep(20);
		const pausedSnap = wired.engine.station.snapshot();
		expect(pausedSnap.globalPause).toBe(true);
		expect(pausedSnap.workers[0].status).toBe("paused");
		expect(pi.wakeMessages).toHaveLength(0);

		// User sends a new real prompt -> clears user-abort globalPause without auto-restarting old W-001
		const input2 = await pi.emit("input", { type: "input", text: "Do task two instead." }, rootCtx);
		expect(input2.text).toContain("F-002");
		expect(wired.engine.station.snapshot().globalPause).toBe(false);
		expect(wired.engine.station.snapshot().workers[0].status).toBe("paused");

		await pi.emit("before_agent_start", { prompt: input2.text, systemPrompt: [] }, rootCtx);
		await pi.tools.get("write").execute("w3", { path: "todo://new:b/key", content: "Do task two instead." }, undefined, undefined, rootCtx);
		await pi.tools.get("write").execute("w4", { path: "todo://new:b/value", content: "Finish task two" }, undefined, undefined, rootCtx);
		const started2 = Promise.withResolvers();
		onWorkerStarted = started2.resolve;
		await pi.tools.get("todo_dispatch").execute("d2", { todos: ["T-002"] }, undefined, undefined, rootCtx);
		await started2.promise;

		// New W-002 starts immediately while old W-001 stays paused!
		expect(workerSignals).toHaveLength(2);
		expect(workerSignals[1].aborted).toBe(false);
		workerResolvers[1].resolve({ exitCode: 0, output: "Task two done" });
		await Bun.sleep(20);
		expect(wired.engine.station.snapshot().workers[1].status).toBe("completed");
		expect(wired.engine.station.snapshot().workers[0].status).toBe("paused");

		await pi.emit("session_shutdown", {}, rootCtx);
		expect(FakeAgentSession.prototype.abort).toBe(originalAbort);
	});

	test("Steward turn ending with stopReason=aborted stops immediately without triggering uncovered Fact nudge loop", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const manager = createJournalManager(cwd);
		const queueClears = [];

		const wired = wireExtension(pi, {}, {
			cwd,
			coalesceWakeMs: 5,
			loadOmp: async () => ({}),
		});

		const rootCtx = {
			cwd,
			hasUI: true,
			session: {
				clearQueue: () => queueClears.push("session"),
				agent: { clearAllQueues: () => queueClears.push("agent") },
			},
			sessionManager: manager,
		};

		await pi.emit("session_start", {}, rootCtx);
		const input1 = await pi.emit("input", { type: "input", text: "Uncovered user prompt that gets Esc-aborted." }, rootCtx);
		await pi.emit("before_agent_start", { prompt: input1.text, systemPrompt: [] }, rootCtx);

		// Simulate Esc aborting the LLM stream (even without AgentSession.prototype.abort)
		const abortedAssistant = { role: "assistant", content: [], stopReason: "aborted" };
		await pi.emit("message_end", { message: abortedAssistant }, rootCtx);
		await pi.emit("agent_end", { messages: [{ role: "user", content: input1.text }, abortedAssistant] }, rootCtx);

		await Bun.sleep(25);
		expect(wired.engine.station.snapshot().globalPause).toBe(true);
		expect(wired.engine.station.snapshot().steward.state).toBe("IDLE");
		expect(pi.wakeMessages).toHaveLength(0);
		expect(queueClears.slice(0, 2)).toEqual(["agent", "session"]);

		await pi.emit("session_shutdown", {}, rootCtx);
	});

	test("external cancellation of runHold async job signal aborts running Workers", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const manager = createJournalManager(cwd);
		const jobController = new AbortController();
		const workerSignals = [];
		const cancelledJobIds = [];
		const started = Promise.withResolvers();

		const wired = wireExtension(pi, {}, {
			cwd,
			coalesceWakeMs: 5,
			loadOmp: async () => ({}),
			runSubprocess(spec) {
				workerSignals.push(spec.signal);
				started.resolve();
				return new Promise((resolve) => {
					spec.signal.addEventListener("abort", () => resolve({ exitCode: 1, aborted: true }), { once: true });
				});
			},
		});

		const rootCtx = {
			cwd,
			hasUI: true,
			sessionManager: manager,
			asyncJobManager: {
				register(_type, _label, fn) {
					void fn(jobController.signal);
					return "hold-1";
				},
				cancel(id) {
					cancelledJobIds.push(id);
				},
				acknowledgeDeliveries() {},
			},
		};

		await pi.emit("session_start", {}, rootCtx);
		const input1 = await pi.emit("input", { type: "input", text: "Background task." }, rootCtx);
		await pi.emit("before_agent_start", { prompt: input1.text, systemPrompt: [] }, rootCtx);
		await pi.tools.get("write").execute("w1", { path: "todo://new:a/key", content: "Background task." }, undefined, undefined, rootCtx);
		await pi.tools.get("write").execute("w2", { path: "todo://new:a/value", content: "Run background" }, undefined, undefined, rootCtx);
		await pi.tools.get("todo_dispatch").execute("d1", { todos: ["T-001"] }, undefined, undefined, rootCtx);
		await pi.emit("agent_end", { messages: [] }, rootCtx);
		await started.promise;

		expect(workerSignals).toHaveLength(1);
		expect(workerSignals[0].aborted).toBe(false);

		// Host cancels asyncJobManager hold job externally (idle Esc)
		jobController.abort("ESC");
		await Bun.sleep(20);

		expect(workerSignals[0].aborted).toBe(true);
		expect(wired.engine.station.snapshot().globalPause).toBe(true);
		expect(wired.engine.station.snapshot().workers[0].status).toBe("paused");
		expect(cancelledJobIds).toContain("hold-1");

		await pi.emit("session_shutdown", {}, rootCtx);
	});
});
