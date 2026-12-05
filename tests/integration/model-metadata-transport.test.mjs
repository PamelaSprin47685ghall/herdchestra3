// Out-of-band `model` metadata transport tests for `todo_dispatch` and `todo_resurrect`.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";

const tempDirs = [];
function makeTempDir() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "herd3-model-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetProcessRegistry();
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function createTestHost({ env = {}, stewardModel = { provider: "kw92/lazy", id: "argon" } } = {}) {
	const cwd = makeTempDir();
	const handlers = new Map();
	const tools = new Map();
	const spawned = [];
	const entries = [];

	const pi = {
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		registerTool(def) {
			tools.set(def.name, def);
		},
		registerCommand() {},
		getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "edit" }, { name: "todo" }, { name: "goal" }],
		getActiveTools: () => ["read", "write", "edit"],
		setActiveTools: async () => {},
		sendUserMessage: async () => {},
		events: { on: () => () => {}, emit() {} },
	};

	const wired = wireExtension(pi, env, {
		cwd,
		loadOmp: async () => ({}),
		async runSubprocess(spec) {
			spawned.push(spec);
			const binding = wired.registry.bindingOf(spec.id);
			await binding?.onContract?.([], {
				goalRuntime: {
					async createGoal() {},
					async dropGoal() {},
					buildContinuationPrompt: () => undefined,
				},
				model: stewardModel,
				configuredThinkingLevel: () => "off",
			});
			wired.engine.station.reconcileWorkerGoal(binding.workerId, binding.epoch, "pause", "paused for test");
			binding?.onTerminal?.("goal");
			return { exitCode: 0, output: "done" };
		},
	});

	const rootCtx = {
		cwd,
		hasUI: true,
		model: stewardModel,
		sessionManager: {
			getSessionId: () => "s1",
			getLeafId: () => `l-${entries.length}`,
			getRecordedCwd: () => cwd,
			getBranch: () => entries,
			getEntries: () => entries,
			appendCustomEntry(customType, data) {
				entries.push({ type: "custom", customType, data });
				return "e1";
			},
		},
	};

	return { cwd, pi, tools, handlers, spawned, wired, rootCtx };
}

describe("out-of-band model metadata transport", () => {
	test("honors explicit model on todo_dispatch and preserves or overrides it on todo_resurrect", async () => {
		const { handlers, tools, spawned, wired, rootCtx } = createTestHost();
		for (const fn of handlers.get("session_start") ?? []) await fn({}, rootCtx);

		wired.engine.station.recordUserFact("Task one. Task two.");
		wired.engine.station.writeUri("todo://new:1/key", "Task one.", { role: "steward" });
		wired.engine.station.writeUri("todo://new:1/value", "Criterion 1", { role: "steward" });
		wired.engine.station.writeUri("todo://new:2/key", "Task two.", { role: "steward" });
		wired.engine.station.writeUri("todo://new:2/value", "Criterion 2", { role: "steward" });

		const disp = await tools.get("todo_dispatch").execute(
			"c1",
			{ todos: ["T-001"], model: "kw92lite/devin/swe-2-1:max" },
			undefined,
			undefined,
			rootCtx,
		);
		expect(disp.isError).toBeUndefined();

		await Bun.sleep(20);
		expect(spawned).toHaveLength(1);
		expect(spawned[0].modelOverride).toBe("kw92lite/devin/swe-2-1:max");
		expect(spawned[0].task).not.toContain("swe-2-1");

		// Resurrect W-001 without passing model -> retains stored model; then override on second resurrect
		await tools.get("todo_resurrect").execute(
			"c2",
			{ id: "W-001", todos: ["T-001", "T-002"] },
			undefined,
			undefined,
			rootCtx,
		);
		await Bun.sleep(20);
		expect(spawned[1].modelOverride).toBe("kw92lite/devin/swe-2-1:max");

		await tools.get("todo_resurrect").execute(
			"c3",
			{ id: "W-001", todos: ["T-002"], model: "kw92lite/openai-codex/gpt-6.2-sol:medium" },
			undefined,
			undefined,
			rootCtx,
		);
		await Bun.sleep(20);
		expect(spawned[2].modelOverride).toBe("kw92lite/openai-codex/gpt-6.2-sol:medium");
	});

	test("resolves fallback chain: HERD_DEFAULT_MODEL -> Steward active model -> anthropic/claude-sonnet-4-6", async () => {
		const fromEnv = createTestHost({ env: { HERD_DEFAULT_MODEL: "kw92/stepfun/step-5:medium" } });
		for (const fn of fromEnv.handlers.get("session_start") ?? []) await fn({}, fromEnv.rootCtx);
		fromEnv.wired.engine.station.recordUserFact("Run default");
		fromEnv.wired.engine.station.writeUri("todo://new:1/key", "Run default", { role: "steward" });
		fromEnv.wired.engine.station.writeUri("todo://new:1/value", "Pass", { role: "steward" });
		await fromEnv.tools.get("todo_dispatch").execute("c1", { todos: ["T-001"] }, undefined, undefined, fromEnv.rootCtx);
		await Bun.sleep(20);
		expect(fromEnv.spawned[0].modelOverride).toBe("kw92/stepfun/step-5:medium");

		const fromSteward = createTestHost({ stewardModel: { provider: "kw92/lazy", id: "argon" } });
		for (const fn of fromSteward.handlers.get("session_start") ?? []) await fn({}, fromSteward.rootCtx);
		fromSteward.wired.engine.station.recordUserFact("Run steward");
		fromSteward.wired.engine.station.writeUri("todo://new:1/key", "Run steward", { role: "steward" });
		fromSteward.wired.engine.station.writeUri("todo://new:1/value", "Pass", { role: "steward" });
		await fromSteward.tools.get("todo_dispatch").execute("c1", { todos: ["T-001"] }, undefined, undefined, fromSteward.rootCtx);
		await Bun.sleep(20);
		expect(fromSteward.spawned[0].modelOverride).toBe("kw92/lazy/argon");
	});
});
