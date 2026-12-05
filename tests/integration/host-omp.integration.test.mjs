// End-to-end host-omp integration tests for Herdchestra 3 v4.0.0 (`F / T / A / W` over `todo://`):
//   1. Universal user input -> Fact (`todo://F-xxx`) via `input` hook (TUI/RPC) AND
//      `AgentSession.prototype.{prompt,steer,followUp}` monkey-patch (Print/ACP),
//      with idempotent single-capture and command/wake pass-through.
//   2. Built-in `todo` tool removed across Steward & Worker; `todo://` listing forbidden.
//   3. Mechanical 100% non-whitespace verbatim `/key` coverage gate & uncovered nudge.
//   4. Full zero-paraphrase lifecycle: Fact -> Dual-DAG Todos -> `todo_dispatch` closure YAML ->
//      Worker deduced `todo://new:*` (Ready Frontier push) + standard task completion Assumption ->
//      Steward `status = done` unlock (auto-acking Assumption) -> Fact auto-`done` -> quiescence.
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
	test("injects Chinese once at Steward and Worker start, including the resumed assignment but not revival replay", async () => {
		const cwd = makeTempDir();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd, loadOmp: async () => ({}) });
		const rootCtx = { cwd, hasUI: false, sessionManager: createJournalManager(cwd).manager };
		const workerId = "W-001-worker";
		const workerCtx = { cwd, agent: { id: workerId } };
		const start = { prompt: "Assignment", systemPrompt: [] };
		const reminder = /# System Requirement:.*简体中文/g;

		await pi.emit("session_start", {}, rootCtx);
		const steward = await pi.emit("before_agent_start", start, rootCtx);
		expect(steward.systemPrompt.join("\n")).not.toContain("简体中文");
		expect(steward.message.content.match(reminder)).toHaveLength(1);

		const binding = { role: "worker", workerId: "W-001", engine: wired.engine, resuming: false };
		wired.registry.bindAgent(workerId, binding);
		const fresh = await pi.emit("before_agent_start", start, workerCtx);
		expect(fresh.message.content.match(reminder)).toHaveLength(1);

		binding.resuming = true;
		expect(await pi.emit("before_agent_start", { ...start, prompt: "", reason: "revive" }, workerCtx)).toBeUndefined();
		const resumed = await pi.emit("before_agent_start", start, workerCtx);
		expect(resumed.message.content.match(reminder)).toHaveLength(1);

		expect(wired.engine.station.chineseCommand("off").chinese).toBe(false);
		const disabled = await pi.emit("before_agent_start", start, rootCtx);
		expect(disabled.message?.content ?? "").not.toMatch(reminder);
		expect(await pi.emit("before_agent_start", start, workerCtx)).toBeUndefined();

		await pi.emit("session_shutdown", {}, workerCtx);
		await pi.emit("session_shutdown", {}, rootCtx);
	});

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

	test("enforces built-in `todo` & `goal` removal, `todo://` field routing, verbatim coverage nudge, Dual-DAG closure dispatch, standard Worker completion, and .jsonl rewind", async () => {
		const cwd = makeTempDir();
		writeFileSync(path.join(cwd, "target.txt"), "v1\n", "utf8");

		const pi = createFakePi();
		const journal = createJournalManager(cwd);
		const workerRuns = [];
		const mcpManager = { getTools: () => [] };
		const rootSession = { getToolByName: (name) => pi.tools.get(name) };
		pi.pi = {
			MAIN_AGENT_ID: "main",
			AgentRegistry: { global: () => ({ get: (id) => (id === "main" ? { session: rootSession } : undefined) }) },
		};

		const wired = wireExtension(pi, {}, {
			cwd,
			getMcpManager: () => mcpManager,
			coalesceWakeMs: 5,
			loadOmp: async () => ({}),
			async runSubprocess(spec) {
				workerRuns.push(spec);
				const binding = wired.registry.bindingOf(spec.id);
				binding.onContract([], {
					model: { provider: "kw92/lazy", id: "argon" },
					configuredThinkingLevel: () => "low",
				});

				// Worker cannot invoke `goal` either
				const workerCtx = { agent: { id: spec.id }, cwd };
				expect(await pi.emit("tool_call", { toolName: "goal", input: { op: "complete" } }, workerCtx)).toMatchObject({
					block: true,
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

				// Worker edits repo file & finishes as a standard task (zero goalRuntime, zero redundant exit ceremony)
				writeFileSync(path.join(cwd, "target.txt"), "v2\n", "utf8");
				return {
					exitCode: 0,
					output: "Updated target.txt to v2; verified content === 'v2\\n'.",
					resolvedModel: "kw92/lazy/argon:low",
				};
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

		// Built-in `todo` tool is blacklisted for Steward; `todo://` listing is denied, while Steward can read repo files and use `goal`!
		expect(pi.getActiveTools()).not.toContain("todo");
		expect(pi.getActiveTools()).toContain("goal");
		expect(pi.getActiveTools()).toContain("bash");
		expect(await pi.emit("tool_call", { toolName: "todo", input: { op: "view" } }, rootCtx)).toMatchObject({ block: true });
		expect(await pi.emit("tool_call", { toolName: "goal", input: { op: "complete" } }, rootCtx)).toBeUndefined();

		const readTool = pi.tools.get("read");
		const writeTool = pi.tools.get("write");
		const editTool = pi.tools.get("edit");
		// Before explicit self-dispatch, Steward cannot read repository files directly; only todo:// is open.
		const undispatchedRepoRead = await readTool.execute("r0", { path: path.join(cwd, "target.txt") }, undefined, undefined, rootCtx);
		expect(undispatchedRepoRead.isError).toBe(true);
		expect(undispatchedRepoRead.details).toEqual({ code: "DISPATCH_REQUIRED" });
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
		expect(pi.wakeMessages[0].prompt).not.toContain("把 target.txt 改成 v2。");
		expect(pi.wakeMessages[0].prompt).toContain("todo://F-xxx/value");
		const retainedFact = await readTool.execute("fact", { path: "todo://F-001/value" }, undefined, undefined, rootCtx);
		expect(retainedFact.content[0].text).toBe("把 target.txt 改成 v2。\n然后确认结尾换行。");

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

		const rejected = await pi.tools.get("todo_dispatch").execute(
			"missing-prerequisite", { todos: ["T-002"] }, undefined, undefined, rootCtx,
		);
		expect(rejected.isError).toBe(true);
		expect(rejected.content[0].text).toBe('Error [UNMET_DEPENDENCIES]: Todo "T-002" has unfinished dependencies outside this dispatch batch: [T-001].');

		// Dispatch T-001 -> W-001 receives full topological YAML closure (F-001 + T-001)!
		const dispOut = await pi.tools.get("todo_dispatch").execute(
			"d1",
			{ todos: ["T-001"], model: "kw92/lazy/argon:low" },
			undefined,
			undefined,
			rootCtx,
		);
		expect(dispOut.isError).toBeUndefined();
		const dispatchText = dispOut.content[0].text;
		expect(dispatchText).toContain("worker: W-001");
		expect(dispatchText).toContain("status: running");
		expect(dispatchText).toContain("- T-001");
		expect(dispatchText).not.toContain("把 target.txt 改成 v2。");
		await pi.emit("agent_end", { messages: [] }, rootCtx);

		await Bun.sleep(30);
		expect(workerRuns).toHaveLength(1);
		expect(workerRuns[0].enableMCP).toBe(true);
		expect(workerRuns[0].mcpManager).toBe(mcpManager);
		expect(workerRuns[0].task).toContain("F-001:");
		expect(workerRuns[0].task).toContain("把 target.txt 改成 v2。");
		expect(workerRuns[0].task).toContain("精确变为 v2\\n");

		// Steward received wake with Worker's standard task completion Assumption A-001 + Worker-created ready T-003!
		expect(pi.wakeMessages.length).toBeGreaterThanOrEqual(2);
		const wakeText = pi.wakeMessages.at(-1).prompt;
		expect(wakeText).toContain("A-001");
		expect(wakeText).toContain("T-003");
		expect(wakeText).toContain("Updated target.txt to v2");

		// Steward verifies and marks T-001 done -> T-002 enters Ready Frontier;
		// marking undispatched T-002 done directly is forbidden until explicitly self-dispatched!
		await pi.emit("before_agent_start", { prompt: wakeText, systemPrompt: [] }, rootCtx);
		const done1 = await writeTool.execute("s1", { path: "todo://T-001/status", content: "done" }, undefined, undefined, rootCtx);
		expect(done1.details.newlyReady).toContain("T-002");
		const prematureDone2 = await writeTool.execute("s2-denied", { path: "todo://T-002/status", content: "done" }, undefined, undefined, rootCtx);
		expect(prematureDone2.isError).toBe(true);
		expect(prematureDone2.details).toEqual({ code: "DISPATCH_REQUIRED" });

		const selfDisp = await pi.tools.get("todo_dispatch").execute(
			"d-self",
			{ todos: ["T-002", "T-003"], model: "self" },
			undefined,
			undefined,
			rootCtx,
		);
		expect(selfDisp.isError).toBeUndefined();
		await writeTool.execute("s2", { path: "todo://T-002/status", content: "done" }, undefined, undefined, rootCtx);
		await writeTool.execute("s3", { path: "todo://T-003/status", content: "done" }, undefined, undefined, rootCtx);

		const doneSnap = wired.engine.station.snapshot();
		expect(doneSnap.assumptions).toHaveLength(1);
		expect(doneSnap.assumptions[0].ack).toBe(true);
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

	test("enforces explicit Steward self-dispatch (`model: 'self'`) and persistently shakes tool results from dispatch to done", async () => {
		const cwd = makeTempDir();
		const targetFile = path.join(cwd, "direct.txt");
		writeFileSync(targetFile, "before\n", "utf8");

		const pi = createFakePi();
		const journal = createJournalManager(cwd);
		let rewriteCalls = 0;
		const estimateSym = Symbol("omp.messageEstimateVersion");
		const agentMessages = [];
		journal.manager.rewriteEntries = async () => {
			rewriteCalls += 1;
		};
		const pushToolResult = (toolCallId, toolName, text) => {
			const msg = {
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text }],
				[estimateSym]: 1,
			};
			agentMessages.push(msg);
			journal.allEntries.push({ type: "message", id: `entry-${toolCallId}`, message: msg });
			return msg;
		};

		const wired = wireExtension(pi, {}, {
			cwd,
			coalesceWakeMs: 5,
			loadOmp: async () => ({}),
		});

		const rootCtx = {
			cwd,
			hasUI: false,
			agent: { state: { messages: agentMessages } },
			sessionManager: journal.manager,
			native(name, params) {
				if (name === "read") return { content: [{ type: "text", text: readFileSync(params.path, "utf8") }] };
				if (name === "write") {
					writeFileSync(params.path, params.content, "utf8");
					return { content: [{ type: "text", text: `wrote ${params.path} (${params.content.length} bytes)` }] };
				}
				return { content: [{ type: "text", text: "ok" }] };
			},
		};

		await pi.emit("session_start", {}, rootCtx);
		// Pre-dispatch tool result must NEVER be shaken when the later self-dispatched Todo finishes.
		const preDispatchMsg = pushToolResult("call-pre", "read", "pre-dispatch context that must remain untouched");

		const inputDelta = await pi.emit("input", { type: "input", text: "更新 direct.txt 为 after。", source: "rpc" }, rootCtx);
		await pi.emit("before_agent_start", { prompt: inputDelta.text, systemPrompt: [] }, rootCtx);

		const readTool = pi.tools.get("read");
		const writeTool = pi.tools.get("write");
		const dispatchTool = pi.tools.get("todo_dispatch");
		await writeTool.execute("k1", { path: "todo://new:self/key", content: "更新 direct.txt 为 after。" }, undefined, undefined, rootCtx);
		await writeTool.execute("v1", { path: "todo://new:self/value", content: "direct.txt 内容为 after" }, undefined, undefined, rootCtx);

		// Skipping todo_dispatch is strictly forbidden: repo write and marking /status = done both fail with DISPATCH_REQUIRED.
		const blockedRepoWrite = await writeTool.execute("rw-denied", { path: targetFile, content: "after\n" }, undefined, undefined, rootCtx);
		expect(blockedRepoWrite.isError).toBe(true);
		expect(blockedRepoWrite.details).toEqual({ code: "DISPATCH_REQUIRED" });
		expect(readFileSync(targetFile, "utf8")).toBe("before\n");

		const blockedDone = await writeTool.execute("done-denied", { path: "todo://T-001/status", content: "done" }, undefined, undefined, rootCtx);
		expect(blockedDone.isError).toBe(true);
		expect(blockedDone.details).toEqual({ code: "DISPATCH_REQUIRED" });

		// Steward explicitly self-dispatches T-001 via `todo_dispatch({ todos: ["T-001"], model: "self" })`.
		const selfDisp = await dispatchTool.execute("call-self-dispatch", { todos: ["T-001"], model: "self" }, undefined, undefined, rootCtx);
		expect(selfDisp.isError).toBeUndefined();
		const dispatchMsg = pushToolResult("call-self-dispatch", "todo_dispatch", selfDisp.content[0].text);

		// Now Steward can execute repository tools; record their toolResult messages in session & journal.
		const repoRead = await readTool.execute("call-repo-read", { path: targetFile }, undefined, undefined, rootCtx);
		expect(repoRead.isError).toBeUndefined();
		const readMsg = pushToolResult("call-repo-read", "read", repoRead.content[0].text.repeat(20));

		const repoWrite = await writeTool.execute("call-repo-write", { path: targetFile, content: "after\n" }, undefined, undefined, rootCtx);
		expect(repoWrite.isError).toBeUndefined();
		expect(readFileSync(targetFile, "utf8")).toBe("after\n");
		const writeMsg = pushToolResult("call-repo-write", "write", repoWrite.content[0].text.repeat(10));

		// Before marking /status = done, T-001 stays pending in self-worker W-001 and F-001 stays covered (not done).
		const pendingSnap = wired.engine.station.snapshot();
		expect(pendingSnap.workers).toHaveLength(1);
		expect(pendingSnap.workers[0]).toMatchObject({
			id: "W-001",
			status: "running",
			self: true,
			model: "self",
			dispatchToolCallId: "call-self-dispatch",
		});
		expect(pendingSnap.todos[0].status).toBe("pending");
		expect(pendingSnap.todos[0].inWorkerId).toBe("W-001");
		expect(pendingSnap.facts[0].status).toBe("covered");
		expect(pendingSnap.active).toBe(true);

		// Attempting to complete `/goal` while T-001 is still pending is rejected with remaining work details.
		const blockedGoalCall = await pi.emit("tool_call", { toolName: "goal", input: { op: "complete" } }, rootCtx);
		expect(blockedGoalCall).toMatchObject({ block: true });
		expect(blockedGoalCall.reason).toContain("T-001 [in worker W-001]: direct.txt 内容为 after");
		const goalTool = pi.tools.get("goal");
		const blockedGoalExec = await goalTool.execute("g-pending", { op: "complete" }, undefined, undefined, rootCtx);
		expect(blockedGoalExec.isError).toBe(true);
		expect(blockedGoalExec.content[0].text).toContain("T-001 [in worker W-001]: direct.txt 内容为 after");

		// Ending turn without marking T-001 done in unattended mode nudges Steward with the self-dispatched Todo.
		await pi.emit("agent_end", { messages: [] }, rootCtx);
		await Bun.sleep(20);
		expect(pi.wakeMessages).toHaveLength(1);
		expect(pi.wakeMessages[0].prompt).toContain("[Todo Nudge]");
		expect(pi.wakeMessages[0].prompt).toContain("T-001");

		// Steward explicitly writes todo://T-001/status = done -> W-001 completes, F-001 settles to done,
		// and all intermediate tool results between `call-self-dispatch` and `done1` are shaken in-place & rewritten to journal!
		await pi.emit("before_agent_start", { prompt: pi.wakeMessages[0].prompt, systemPrompt: [] }, rootCtx);
		const doneOut = await writeTool.execute("done1", { path: "todo://T-001/status", content: "done" }, undefined, undefined, rootCtx);
		expect(doneOut.isError).toBeUndefined();
		expect(doneOut.details.shaken).toMatchObject({
			shakenCount: 2,
			shakenToolCallIds: ["call-repo-read", "call-repo-write"],
		});
		expect(rewriteCalls).toBe(1);

		// Verify in-place mutation and consistency across agent.state.messages and sessionManager branch entries:
		expect(preDispatchMsg.content[0].text).toBe("pre-dispatch context that must remain untouched");
		expect(preDispatchMsg.prunedAt).toBeUndefined();
		expect(dispatchMsg.content[0].text).toContain("worker: W-001");
		expect(dispatchMsg.prunedAt).toBeUndefined();
		expect(readMsg.content[0].text).toMatch(/^\[shaken ~\d+ tokens \(W-001: T-001 done\)\]$/);
		expect(typeof readMsg.prunedAt).toBe("number");
		expect(readMsg[estimateSym]).toBe(2);
		expect(writeMsg.content[0].text).toMatch(/^\[shaken ~\d+ tokens \(W-001: T-001 done\)\]$/);
		expect(typeof writeMsg.prunedAt).toBe("number");
		expect(writeMsg[estimateSym]).toBe(2);

		const settledSnap = wired.engine.station.snapshot();
		expect(settledSnap.todos[0].status).toBe("done");
		expect(settledSnap.workers[0].status).toBe("completed");
		expect(settledSnap.facts[0].status).toBe("done");
		expect(settledSnap.active).toBe(false);

		// Once all cards are settled, completing `/goal` is allowed.
		expect(await pi.emit("tool_call", { toolName: "goal", input: { op: "complete" } }, rootCtx)).toBeUndefined();
		const allowedGoalExec = await goalTool.execute("g-done", { op: "complete" }, undefined, undefined, rootCtx);
		expect(allowedGoalExec.isError).toBeUndefined();

		await pi.emit("session_shutdown", {}, rootCtx);
	});
});
