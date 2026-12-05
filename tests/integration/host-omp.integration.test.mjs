// End-to-end host-omp integration tests for Herdchestra 3 v4.0.0 (`F / T / A / W` over `todo://`):
//   1. Universal user input -> Fact (`todo://F-xxx`) via `input` hook (TUI/RPC) AND
//      `AgentSession.prototype.{prompt,steer,followUp}` monkey-patch (Print/ACP),
//      with idempotent single-capture and command/wake pass-through.
//   2. Built-in `todo` tool removed across Steward & Worker; `todo://` listing forbidden.
//   3. Mechanical 100% non-whitespace verbatim `/key` coverage gate & uncovered nudge.
//   4. Full zero-paraphrase lifecycle: Fact -> Dual-DAG Todos -> `todo_dispatch` closure YAML ->
//      Worker deduced `todo://new:*` (Ready Frontier push) + `todo_side` Assumption + `goal(complete)` ->
//      Steward `status = done` unlock -> `todo_resurrect` incremental closure -> Fact auto-`done` -> quiescence.
//   5. Pure official `.jsonl` session journal (`herdchestra3:state`) with `/branch` & `/rewind` fidelity
//      and zero `.kanban/` directory on disk.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { JOURNAL_CUSTOM_TYPE } from "../../host-omp/src/host/journal.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";

const tempDirs = [];
function makeTempDir() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "herd3-e2e-"));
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
	const wakeMessages = [];

	const builtIns = [
		"read",
		"write",
		"edit",
		"bash",
		"eval",
		"grep",
		"glob",
		"find",
		"lsp",
		"ast_grep",
		"ast_edit",
		"apply_patch",
		"task",
		"wait",
		"ask",
		"goal",
		"todo",
		"think",
		"report_issue",
	].map((name) => ({
		name,
		sourceInfo: { source: "builtin" },
		description: `Native ${name}`,
		parameters: { type: "object", properties: { path: { type: "string" } } },
		execute: (_id, params, _sig, _upd, ctx) => ctx.native(name, params),
	}));

	for (const tool of builtIns) tools.set(tool.name, tool);
	let activeTools = builtIns.map((t) => t.name);

	return {
		handlers,
		tools,
		commands,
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

function createJournalManager(cwd) {
	const allEntries = [];
	let branchEntries = allEntries;
	return {
		allEntries,
		getBranchEntries: () => branchEntries,
		setBranchEntries(slice) {
			branchEntries = slice;
		},
		manager: {
			getSessionId: () => "root-session",
			getLeafId: () => `leaf-${branchEntries.length}`,
			getRecordedCwd: () => cwd,
			getCwd: () => cwd,
			getBranch: () => branchEntries,
			getEntries: () => allEntries,
			appendCustomEntry(customType, data) {
				const entry = { id: `entry-${allEntries.length + 1}`, type: "custom", customType, data };
				allEntries.push(entry);
				if (branchEntries !== allEntries) branchEntries.push(entry);
				return entry.id;
			},
		},
	};
}

describe("Herdchestra 3 v4.0.0 end-to-end integration", () => {
	test("captures user input into F-xxx across input hook (TUI/RPC) and AgentSession.prompt (Print/ACP) without double-wrapping", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const promptsReceived = [];
		class FakeAgentSession {
			constructor(sessionManager) {
				this.sessionManager = sessionManager;
			}
			getAllToolInfos() {
				return pi.getAllTools();
			}
			async prompt(text, options) {
				promptsReceived.push({ text, options });
				return true;
			}
			async steer(text) {
				promptsReceived.push({ steer: text });
			}
			async followUp(text) {
				promptsReceived.push({ followUp: text });
			}
		}

		const journal = createJournalManager(cwd);
		const wired = wireExtension(pi, {}, {
			cwd,
			coalesceWakeMs: 0,
			loadOmp: async () => ({ AgentSession: FakeAgentSession }),
		});
		const liveSession = new FakeAgentSession(journal.manager);
		const rootCtx = {
			cwd,
			hasUI: true,
			session: liveSession,
			sessionManager: journal.manager,
			native: () => ({ content: [{ type: "text", text: "ok" }] }),
		};

		await pi.emit("session_start", {}, rootCtx);

		// 1. Slash commands, shell escapes, queue shorthands, and synthetic prompts pass through untouched!
		expect(await pi.emit("input", { type: "input", text: "/kanban", source: "interactive" }, rootCtx)).toBeUndefined();
		expect(await pi.emit("input", { type: "input", text: "!ls -la", source: "rpc" }, rootCtx)).toBeUndefined();
		expect(await pi.emit("input", { type: "input", text: "=> queued item", source: "interactive" }, rootCtx)).toBeUndefined();
		await liveSession.prompt("manual continue", { synthetic: true });
		expect(wired.engine.station.snapshot().facts).toHaveLength(0);

		// 2. RPC / TUI mode: `emitInput` rewrites user input into F-001 `[Todo delta]`, and subsequent `session.prompt` does NOT double-wrap!
		const rpcHookOut = await pi.emit(
			"input",
			{ type: "input", text: "请把配置加载改成惰性初始化。", source: "rpc" },
			rootCtx,
		);
		expect(rpcHookOut?.text).toContain("[Todo delta]");
		expect(rpcHookOut?.text).toContain("entity: F-001");
		expect(rpcHookOut?.text).toContain("请把配置加载改成惰性初始化。");
		await liveSession.prompt(rpcHookOut.text);
		expect(wired.engine.station.snapshot().facts).toHaveLength(1);
		expect(promptsReceived.at(-1).text).toBe(rpcHookOut.text);

		// 3. Print / Headless / ACP mode (bypasses `emitInput`, calls `session.prompt` directly) -> still becomes F-002!
		await liveSession.prompt("同时补一条边界测试。");
		const snap = wired.engine.station.snapshot();
		expect(snap.facts.map((f) => f.id)).toEqual(["F-001", "F-002"]);
		expect(promptsReceived.at(-1).text).toContain("entity: F-002");
		expect(promptsReceived.at(-1).text).toContain("同时补一条边界测试。");

		await pi.emit("session_shutdown", {}, rootCtx);
	});

	test("enforces built-in `todo` removal, `todo://` field routing, verbatim coverage nudge, Dual-DAG closure dispatch, Worker side/goal, and .jsonl rewind", async () => {
		const cwd = makeTempDir();
		writeFileSync(path.join(cwd, "target.txt"), "v1\n", "utf8");

		const pi = createFakePi();
		const journal = createJournalManager(cwd);
		const workerRuns = [];

		const wired = wireExtension(pi, {}, {
			cwd,
			coalesceWakeMs: 5,
			loadOmp: async () => ({}),
			async runSubprocess(spec) {
				workerRuns.push(spec);
				const binding = wired.registry.bindingOf(spec.id);
				await binding.onContract([], {
					goalRuntime: {
						async createGoal() {},
						async dropGoal() {},
						buildContinuationPrompt: () => undefined,
					},
					model: { provider: "kw92/lazy", id: "argon" },
					configuredThinkingLevel: () => "low",
				});

				// Worker creates a deduced infrastructure Todo on the shared whiteboard!
				const workerCaller = {
					role: "worker",
					workerId: binding.workerId,
					epoch: binding.epoch,
					sessionKey: binding.workerId,
				};
				wired.engine.station.writeUri("todo://new:infra/key", "T-001", workerCaller);
				wired.engine.station.writeUri("todo://new:infra/value", "Verify v2 newline invariant", workerCaller);

				// Worker edits repo file & emits concrete Assumption via todo_side, then departs via goal(complete)
				writeFileSync(path.join(cwd, "target.txt"), "v2\n", "utf8");
				const workerCtx = { agent: { id: spec.id }, cwd };
				const sideOut = await pi.tools.get("todo_side").execute(
					"s1",
					{ todos: ["T-001"], body: "Updated target.txt to v2; verified content === 'v2\\n'." },
					undefined,
					undefined,
					workerCtx,
				);
				expect(sideOut.isError).toBeUndefined();

				wired.engine.station.reconcileWorkerGoal(binding.workerId, binding.epoch, "complete", "target.txt updated");
				binding.onTerminal("goal");
				return { exitCode: 0, output: "done", resolvedModel: "kw92/lazy/argon:low" };
			},
		});

		const rootCtx = {
			cwd,
			hasUI: true,
			model: { provider: "kw92/lazy", id: "argon" },
			sessionManager: journal.manager,
			native(name, params) {
				if (name === "read") return { content: [{ type: "text", text: readFileSync(params.path, "utf8") }] };
				return { content: [{ type: "text", text: "ok" }] };
			},
		};

		await pi.emit("session_start", {}, rootCtx);

		// Built-in `todo` tool is blacklisted for Steward; repo file reads and `todo://` listing are denied!
		expect(pi.getActiveTools()).not.toContain("todo");
		expect(await pi.emit("tool_call", { toolName: "todo", input: { op: "view" } }, rootCtx)).toMatchObject({ block: true });

		const readTool = pi.tools.get("read");
		const writeTool = pi.tools.get("write");
		const editTool = pi.tools.get("edit");
		expect((await readTool.execute("r0", { path: "target.txt" }, undefined, undefined, rootCtx)).isError).toBe(true);
		expect((await readTool.execute("r1", { path: "todo://" }, undefined, undefined, rootCtx)).isError).toBe(true);

		// User submits two-sentence request -> F-001
		const inputDelta = await pi.emit(
			"input",
			{ type: "input", text: "把 target.txt 改成 v2。\n然后确认结尾换行。", source: "interactive" },
			rootCtx,
		);
		expect(inputDelta.text).toContain("F-001");

		// Steward covers ONLY the first sentence and ends turn -> must get nudged with uncovered second sentence!
		await pi.emit("before_agent_start", { prompt: inputDelta.text, systemPrompt: [] }, rootCtx);
		await writeTool.execute("w1", { path: "todo://new:a/key", content: "把 target.txt 改成 v2。" }, undefined, undefined, rootCtx);
		await writeTool.execute("w2", { path: "todo://new:a/value", content: "target.txt 内容变为 v2" }, undefined, undefined, rootCtx);
		await pi.emit("agent_end", { messages: [] }, rootCtx);

		await Bun.sleep(20);
		expect(pi.wakeMessages).toHaveLength(1);
		expect(pi.wakeMessages[0].prompt).toContain("[Todo Nudge]");
		expect(pi.wakeMessages[0].prompt).toContain("然后确认结尾换行。");

		// Steward covers the remaining sentence (`T-002`, depending on `T-001`), edits T-001/value via `edit`, and dispatches `T-001`!
		await pi.emit("before_agent_start", { prompt: pi.wakeMessages[0].prompt, systemPrompt: [] }, rootCtx);
		await writeTool.execute("w3", { path: "todo://new:b/key", content: "然后确认结尾换行。" }, undefined, undefined, rootCtx);
		await writeTool.execute("w4", { path: "todo://new:b/depend", content: "T-001" }, undefined, undefined, rootCtx);
		await writeTool.execute("w5", { path: "todo://new:b/value", content: "确认末尾含 \\n" }, undefined, undefined, rootCtx);
		const editOut = await editTool.execute(
			"e1",
			{ path: "todo://T-001/value", old_string: "变为 v2", new_string: "精确变为 v2\\n" },
			undefined,
			undefined,
			rootCtx,
		);
		expect(editOut.isError).toBeUndefined();
		expect(wired.engine.station.snapshot().facts[0].status).toBe("covered");

		// Checkpoint journal length before dispatch to test branch rewind later
		await Bun.sleep(10);
		const preDispatchBranch = journal.allEntries.slice();

		// Dispatch T-001 -> W-001 receives full topological YAML closure (F-001 + T-001)!
		const dispOut = await pi.tools.get("todo_dispatch").execute(
			"d1",
			{ todos: ["T-001"], model: "kw92/lazy/argon:low" },
			undefined,
			undefined,
			rootCtx,
		);
		expect(dispOut.isError).toBeUndefined();
		await pi.emit("agent_end", { messages: [] }, rootCtx);

		await Bun.sleep(30);
		expect(workerRuns).toHaveLength(1);
		expect(workerRuns[0].task).toContain("F-001:");
		expect(workerRuns[0].task).toContain("把 target.txt 改成 v2。");
		expect(workerRuns[0].task).toContain("精确变为 v2\\n");

		// Steward received wake with Worker's Assumption A-001 + goal exit A-002 + Worker-created ready T-003!
		expect(pi.wakeMessages.length).toBeGreaterThanOrEqual(2);
		const wakeText = pi.wakeMessages.at(-1).prompt;
		expect(wakeText).toContain("A-001");
		expect(wakeText).toContain("T-003");
		expect(wakeText).toContain("Updated target.txt to v2");

		// Steward verifies, marks T-001, T-002, T-003 done, acknowledges A-001 & A-002 -> F-001 auto-transitions to `done`!
		await pi.emit("before_agent_start", { prompt: wakeText, systemPrompt: [] }, rootCtx);
		const done1 = await writeTool.execute("s1", { path: "todo://T-001/status", content: "done" }, undefined, undefined, rootCtx);
		expect(done1.details.newlyReady).toContain("T-002");
		await writeTool.execute("s2", { path: "todo://T-002/status", content: "done" }, undefined, undefined, rootCtx);
		await writeTool.execute("s3", { path: "todo://T-003/status", content: "done" }, undefined, undefined, rootCtx);
		await pi.tools.get("todo_ack").execute("a1", { todos: ["A-001", "A-002"] }, undefined, undefined, rootCtx);

		const doneSnap = wired.engine.station.snapshot();
		expect(doneSnap.facts[0].status).toBe("done");
		expect(doneSnap.active).toBe(false);
		expect(existsSync(path.join(cwd, ".kanban"))).toBe(false);
		expect(journal.allEntries.some((e) => e.customType === JOURNAL_CUSTOM_TYPE)).toBe(true);

		// Simulate `/branch` rewind back to `preDispatchBranch`: whiteboard rewinds to T-001/T-002 pending,
		// while monotonic sequence floor remembers T-003 so the next Todo becomes T-004!
		journal.setBranchEntries(preDispatchBranch.slice());
		await pi.emit("session_branch", { type: "session_branch" }, rootCtx);
		const rewoundSnap = wired.engine.station.snapshot();
		expect(rewoundSnap.todos.map((t) => t.id)).toEqual(["T-001", "T-002"]);
		expect(rewoundSnap.todos[0].status).toBe("pending");
		await writeTool.execute("w6", { path: "todo://new:after_branch/key", content: "T-001" }, undefined, undefined, rootCtx);
		const postBranch = await writeTool.execute("w7", { path: "todo://new:after_branch/value", content: "Post-branch check" }, undefined, undefined, rootCtx);
		expect(postBranch.details.entityId).toBe("T-004");

		await pi.emit("session_shutdown", {}, rootCtx);
	});
});
