import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/engine.mjs";
import { JOURNAL_CUSTOM_TYPE } from "../../src/station/domain/board-codec.mjs";
import { planWorkerSpec } from "../../src/station/domain/board-planners.mjs";
import { addChineseReminder, chineseEnv } from "../../host-omp/src/domain/activation-policy.mjs";

describe("chinese policy", () => {
	test("defaults on, switches, validates and survives journal hydration", () => {
		const engine = createEngine();
		const station = engine.station;
		expect(station.snapshot().chinese).toBe(true);
		expect(engine.stewardSystemPrompt).toContain("简体中文");
		expect(addChineseReminder(undefined, station.chineseReminder()).content).toContain("简体中文");
		expect(station.chineseCommand("chinese off").chinese).toBe(false);
		expect(engine.stewardSystemPrompt).not.toContain("简体中文");
		expect(addChineseReminder(undefined, station.chineseReminder())).toBeUndefined();
		expect(station.chineseCommand("off").chinese).toBe(false);
		expect(station.chineseCommand("nonsense").ok).toBe(false);

		const journalEntry = {
			type: "custom",
			customType: JOURNAL_CUSTOM_TYPE,
			data: station.serializedJournalEntry(),
		};
		const restored = createEngine();
		expect(restored.station.hydrateFromBranch({ branchEntries: [journalEntry], allEntries: [journalEntry] }).ok).toBe(true);
		expect(restored.station.chineseCommand("status").chinese).toBe(false);
		expect(restored.station.chineseCommand("toggle").chinese).toBe(true);
		expect(restored.station.chineseCommand("on").chinese).toBe(true);
	});

	test("environment precedence and legacy switches", () => {
		expect(chineseEnv({})).toBeNull();
		expect(chineseEnv({ HERD_CHINESE: "on", HERD_DISABLE_CHINESE: "1" })).toBe(true);
		expect(chineseEnv({ HERD_DISABLE_CHINESE: "true", HERD_CHINESE_REMINDER: "on" })).toBe(false);
		expect(chineseEnv({ HERD_CHINESE_REMINDER: "off" })).toBe(false);
		expect(chineseEnv({ HERD_DISABLE_CHINESE_REMINDER: "1" })).toBe(false);
		expect(() => chineseEnv({ HERD_CHINESE: "invalid" })).toThrow();
	});

	test("worker fresh and resume prompts follow chinese policy", () => {
		const state = {
			facts: [{ id: "F-001", value: "Test input", createdAt: 1 }],
			todos: [{ id: "T-001", kind: "root", sourceFactId: "F-001", key: "Test input", value: "Accept", dependAll: [], status: "pending" }],
			assumptions: [],
			workers: [],
		};
		for (const enabled of [true, false]) {
			const worker = { id: "W-001", todos: ["T-001"], sessionRef: { agentId: "W-001-worker" }, contextManifest: {} };
			const launch = { worker, epoch: 1, pendingResume: { kind: "resurrection" } };
			const spec = planWorkerSpec(launch, state, null, null, enabled);
			expect(spec.prompt.includes("简体中文")).toBe(enabled);
			expect(spec.resumePrompt.includes("简体中文")).toBe(enabled);
		}
	});
});
