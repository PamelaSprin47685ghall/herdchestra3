import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createEngine } from "../../src/index.mjs";
import { deserializeBoard } from "../../src/station/domain/board-codec.mjs";
import { DEFAULT_MODEL } from "../../src/station/domain/primitives.mjs";
import { buildStewardSystemPrompt } from "../../src/station/domain/prompts.mjs";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";
import { DEFAULT_SPAWN_MODEL } from "../../host-omp/src/domain/task-runner-policy.mjs";
import { defaultModelEnv } from "../../host-omp/src/domain/activation-policy.mjs";
import { getProcessRegistry, resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { normalizeKanbanBoard } from "../../host-omp-ui/src/station/domain/kanban-model.mjs";

const tempDirs = [];

function makeTempDir() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "herd3-model-meta-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetProcessRegistry();
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function fakeGoal() {
	return {
		objective: undefined,
		status: undefined,
		async dropGoal() { this.objective = undefined; this.status = undefined; },
		async createGoal({ objective }) { this.objective = objective; this.status = "active"; },
		buildContinuationPrompt() {},
	};
}

function createFixture({ env = {}, rootModel = null } = {}) {
	const cwd = makeTempDir();
	const registry = getProcessRegistry();
	const spawnRequests = [];
	const stageSpecs = [];
	const persisted = [];
	let engine = null;
	const rootCtx = {
		cwd,
		...(rootModel ? { model: rootModel } : {}),
		agent: { id: "Main" },
		sessionManager: {
			getSessionFile: () => path.join(cwd, "steward.jsonl"),
			getSessionId: () => "root-session",
		},
	};
	const resolveDefaultModel = () =>
		defaultModelEnv(env) ?? (rootCtx.model ? `${rootCtx.model.provider}/${rootCtx.model.id}` : null);

	const tools = [{ name: "read", description: "Read", parameters: { type: "object" } }];
	const taskRunner = createTaskRunner({
		pi: { getAllTools: () => tools },
		registry,
		getRootContext: () => rootCtx,
		getDefaultModel: resolveDefaultModel,
		extensionPath: null,
		runSubprocessOverride: async (input) => {
			spawnRequests.push({
				id: input.id,
				agentName: input.agent?.name,
				agentModel: input.agent?.model,
				modelOverride: input.modelOverride,
				parentActiveModelPattern: input.parentActiveModelPattern,
				task: input.task,
			});
			const binding = registry.bindingOf(input.id);
			if (binding) {
				const liveSession = {
					goalRuntime: fakeGoal(),
					model: { provider: "mock", id: input.modelOverride },
					configuredThinkingLevel: () => "off",
					getEnabledToolNames: () => ["read"],
					getAllToolInfos: () => tools,
				};
				await binding.onContract(tools, liveSession);
				if (binding.role === "devops") {
					engine.station.reconcileDevOpsGoal(binding.cardId, binding.epoch, "complete", { text: "DevOps complete" });
				} else {
					engine.station.executeVerdict(binding.cardId, binding.epoch, "APPROVE", { text: "QA approved" });
				}
				binding.onTerminal(binding.role === "devops" ? "goal" : "kanban_verdict");
			}
			return { exitCode: 0, output: "done", resolvedModel: input.modelOverride };
		},
	});

	engine = createEngine({
		defaultModel: resolveDefaultModel,
		host: {
			session: {
				roleOf: () => ({ role: "steward", cardId: null, epoch: null }),
				isInteractive: () => true,
			},
			task: {
				run(spec) {
					stageSpecs.push({ cardId: spec.cardId, stage: spec.stage, role: spec.role, epoch: spec.epoch, model: spec.model, prompt: spec.prompt });
					return taskRunner.run(spec);
				},
			},
			storage: {
				saveBoard: async (serialized) => { persisted.push(serialized); },
			},
		},
	});

	const triageApply = engine.tools.find((t) => t.name === "kanban_triage_apply");
	const resurrect = engine.tools.find((t) => t.name === "kanban_resurrect");
	return { engine, triageApply, resurrect, spawnRequests, stageSpecs, persisted };
}

async function waitFor(predicate, timeoutMs = 1500) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for board condition");
		await Bun.sleep(5);
	}
}

describe("out-of-band model metadata transport", () => {
	test("transports explicit model and qaModel end-to-end from kanban_triage_apply to persisted card and resolved spawn configs", async () => {
		const { engine, triageApply, spawnRequests, stageSpecs } = createFixture();
		engine.station.onUserPrompt();

		const dispatchNote = "BOARD-ONLY-RATIONALE-NEVER-IN-WORKER-PROMPT";
		const res = triageApply.execute("call-1", {
			emit: [{
				title: "Explicit model transport",
				mission: "Implement feature X",
				guards: ["Finish directly when verified"],
				checks: ["Exercise feature X"],
				scope: ["src"],
				estimatedMinutes: 15,
				model: "kw92/lazy/deepseek:low",
				qaModel: "kw92/lazy/deepseek:high",
			}],
			note: dispatchNote,
		}, null, null, {});
		expect(res.isError).not.toBe(true);

		await waitFor(() => spawnRequests.length === 2 && engine.station.cardView("K-001").card.column === "done");

		const persistedBoard = JSON.parse(engine.station.serializedBoard());
		const storedCard = persistedBoard.cards.find((c) => c.id === "K-001");
		expect(storedCard.model).toBe("kw92/lazy/deepseek:low");
		expect(storedCard.qaModel).toBe("kw92/lazy/deepseek:high");
		expect(storedCard.note).toBe(dispatchNote);

		// UI board normalizer mirrors model, qaModel, and note at the same metadata tier.
		const uiBoard = normalizeKanbanBoard(persistedBoard);
		expect(uiBoard.cards[0]).toMatchObject({
			id: "K-001",
			model: "kw92/lazy/deepseek:low",
			qaModel: "kw92/lazy/deepseek:high",
			note: dispatchNote,
			estimatedMinutes: 15,
		});

		const devopsStage = stageSpecs.find((s) => s.stage === "devops");
		const qaStage = stageSpecs.find((s) => s.stage === "qa");
		expect(devopsStage.model).toBe("kw92/lazy/deepseek:low");
		expect(qaStage.model).toBe("kw92/lazy/deepseek:high");

		const devopsSpawn = spawnRequests.find((r) => r.id === "K-001-devops");
		const qaSpawn = spawnRequests.find((r) => r.id === "K-001-qa");
		expect(devopsSpawn).toMatchObject({ agentName: "kanban-devops", agentModel: "kw92/lazy/deepseek:low", modelOverride: "kw92/lazy/deepseek:low" });
		expect(qaSpawn).toMatchObject({ agentName: "kanban-qa", agentModel: "kw92/lazy/deepseek:high", modelOverride: "kw92/lazy/deepseek:high" });

		// Neither model metadata nor dispatch note leaks into rendered SKILL.md or worker prompts.
		expect(devopsSpawn.task).not.toContain(dispatchNote);
		expect(qaSpawn.task).not.toContain(dispatchNote);
		expect(devopsSpawn.task).not.toContain("# Notes");
		expect(qaSpawn.task).not.toContain("# Notes");
		expect(devopsSpawn.task).not.toContain("kw92/lazy/deepseek:low");
		expect(qaSpawn.task).not.toContain("kw92/lazy/deepseek:high");
	});

	test("resolves documented global default when absent, partial, blank, or literal 'default', and honors HERD_DEFAULT_MODEL / rootCtx.model", async () => {
		expect(DEFAULT_MODEL).toBe(DEFAULT_SPAWN_MODEL);
		expect(DEFAULT_MODEL).toBeTruthy();
		expect(DEFAULT_MODEL.toLowerCase()).not.toBe("default");

		// 1. Neither model nor qaModel set -> both resolve to DEFAULT_MODEL (never undefined/blank/"default").
		{
			const { engine, triageApply, spawnRequests } = createFixture();
			engine.station.onUserPrompt();
			triageApply.execute("call-1", {
				emit: [{ title: "Default both", mission: "m", guards: ["g"], checks: ["c"] }],
			}, null, null, {});
			await waitFor(() => spawnRequests.length === 2);
			expect(spawnRequests[0].modelOverride).toBe(DEFAULT_MODEL);
			expect(spawnRequests[0].agentModel).toBe(DEFAULT_MODEL);
			expect(spawnRequests[1].modelOverride).toBe(DEFAULT_MODEL);
			expect(spawnRequests[1].agentModel).toBe(DEFAULT_MODEL);
		}

		// 2. Only DevOps model set -> QA independently falls back to documented default (never inherits DevOps model).
		{
			const { engine, triageApply, spawnRequests } = createFixture();
			engine.station.onUserPrompt();
			triageApply.execute("call-2", {
				emit: [{ title: "Only devops", mission: "m", guards: ["g"], checks: ["c"], model: "kw92/lazy/deepseek:low" }],
			}, null, null, {});
			await waitFor(() => spawnRequests.length === 2);
			expect(spawnRequests[0].modelOverride).toBe("kw92/lazy/deepseek:low");
			expect(spawnRequests[1].modelOverride).toBe(DEFAULT_MODEL);
		}

		// 3. Only QA model set -> DevOps falls back to documented default, QA uses explicit qaModel.
		{
			const { engine, triageApply, spawnRequests } = createFixture();
			engine.station.onUserPrompt();
			triageApply.execute("call-3", {
				emit: [{ title: "Only qa", mission: "m", guards: ["g"], checks: ["c"], qaModel: "kw92/lazy/deepseek:high" }],
			}, null, null, {});
			await waitFor(() => spawnRequests.length === 2);
			expect(spawnRequests[0].modelOverride).toBe(DEFAULT_MODEL);
			expect(spawnRequests[1].modelOverride).toBe("kw92/lazy/deepseek:high");
		}

		// 4. Literal "default" or blank strings normalize to absent and resolve to configured global default.
		{
			const { engine, triageApply, spawnRequests } = createFixture({ env: { HERD_DEFAULT_MODEL: "openai/gpt-5.4" } });
			engine.station.onUserPrompt();
			triageApply.execute("call-4", {
				emit: [{ title: "Literal default", mission: "m", guards: ["g"], checks: ["c"], model: "default", qaModel: "   " }],
			}, null, null, {});
			await waitFor(() => spawnRequests.length === 2);
			expect(spawnRequests[0].modelOverride).toBe("openai/gpt-5.4");
			expect(spawnRequests[1].modelOverride).toBe("openai/gpt-5.4");
			expect(engine.station.cardView("K-001").card.model).toBeNull();
			expect(engine.station.cardView("K-001").card.qaModel).toBeNull();
		}

		// 5. Steward active model used as default when HERD_DEFAULT_MODEL is unset, without overriding explicit choice.
		{
			const { engine, triageApply, spawnRequests } = createFixture({ rootModel: { provider: "kw92", id: "lazy/argon" } });
			engine.station.onUserPrompt();
			triageApply.execute("call-5", {
				emit: [{ title: "Parent model default", mission: "m", guards: ["g"], checks: ["c"], qaModel: "kw92/lazy/deepseek:high" }],
			}, null, null, {});
			await waitFor(() => spawnRequests.length === 2);
			expect(spawnRequests[0].modelOverride).toBe("kw92/lazy/argon");
			expect(spawnRequests[1].modelOverride).toBe("kw92/lazy/deepseek:high");
		}
	});

	test("preserves stored model and qaModel across resurrection and resolves legacy model-less cards to default", async () => {
		const { engine, triageApply, resurrect, spawnRequests } = createFixture({ env: { HERD_DEFAULT_MODEL: "openai/gpt-5.4" } });
		engine.station.onUserPrompt();
		triageApply.execute("call-1", {
			emit: [{
				title: "Resurrectable card",
				mission: "Initial work",
				guards: ["g"],
				checks: ["c"],
				model: "kw92/lazy/deepseek:low",
				qaModel: "kw92/lazy/deepseek:high",
			}],
		}, null, null, {});
		await waitFor(() => spawnRequests.length === 2 && engine.station.cardView("K-001").card.column === "done");

		// Resurrect done card -> relaunched DevOps and QA keep stored card models rather than falling back to HERD_DEFAULT_MODEL.
		const reopened = resurrect.execute("call-2", { id: "K-001", reason: "Re-verify edge case" }, null, null, {});
		expect(reopened.isError).not.toBe(true);
		await waitFor(() => spawnRequests.length === 4 && engine.station.cardView("K-001").card.column === "done");

		expect(spawnRequests[2]).toMatchObject({ id: "K-001-devops", modelOverride: "kw92/lazy/deepseek:low", agentModel: "kw92/lazy/deepseek:low" });
		expect(spawnRequests[3]).toMatchObject({ id: "K-001-qa", modelOverride: "kw92/lazy/deepseek:high", agentModel: "kw92/lazy/deepseek:high" });

		// Legacy card with no stored model/qaModel fields deserializes and resurrects cleanly to documented default.
		const saved = JSON.parse(engine.station.serializedBoard());
		delete saved.cards[0].model;
		delete saved.cards[0].qaModel;
		const decoded = deserializeBoard(saved, { now: Date.now() });
		expect(decoded.ok).toBe(true);
		expect(decoded.state.cards[0].model).toBeNull();
		expect(decoded.state.cards[0].qaModel).toBeNull();

		const legacyFixture = createFixture();
		expect(legacyFixture.engine.station.restore(saved).ok).toBe(true);
		legacyFixture.engine.station.onUserPrompt();
		const legacyResurrect = legacyFixture.resurrect.execute("call-3", { id: "K-001", reason: "Legacy re-run" }, null, null, {});
		expect(legacyResurrect.isError).not.toBe(true);
		await waitFor(() => legacyFixture.spawnRequests.length === 2 && legacyFixture.engine.station.cardView("K-001").card.column === "done");
		expect(legacyFixture.spawnRequests[0].modelOverride).toBe(DEFAULT_MODEL);
		expect(legacyFixture.spawnRequests[1].modelOverride).toBe(DEFAULT_MODEL);
	});

	test("Steward prompt and kanban_triage_apply schema declare out-of-band model metadata and forbid in-band model prose", () => {
		const stewardPrompt = buildStewardSystemPrompt();
		expect(stewardPrompt).toContain("Model selection travels strictly out-of-band as structured dispatch metadata");
		expect(stewardPrompt).toContain("on the same footing as `note`");
		expect(stewardPrompt).toContain("NEVER write model-selection rationale into the card body, `# Notes`, `mission`, `guards`, `checks`, or `note`");

		const { triageApply } = createFixture();
		expect(triageApply.description).toContain("out-of-band");
		expect(triageApply.description).toContain("`model` / `qaModel`");
		expect(triageApply.parameters.properties.emit.items.properties.model.description).toContain("out-of-band");
		expect(triageApply.parameters.properties.emit.items.properties.qaModel.description).toContain("out-of-band");
		expect(triageApply.parameters.properties.note.description).toContain("not injected into worker prompts");
	});
});
