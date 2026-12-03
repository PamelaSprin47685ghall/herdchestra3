import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/engine.mjs";
import { planStageSpec } from "../../src/station/domain/board-planners.mjs";
import { addChineseReminder, chineseEnv } from "../../host-omp/src/domain/activation-policy.mjs";

describe("chinese policy", () => {
 test("defaults on, switches, validates and survives serialization", () => {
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
  const restored = createEngine();
  expect(restored.station.restore(station.serializedBoard()).ok).toBe(true);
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
 test("stage fresh and resume prompts follow policy for both roles", () => {
  for (const stage of ["devops", "qa"]) for (const enabled of [true, false]) {
   const card = { id: "K-001", title: "test", gen: 0, revisions: 0, scope: [], devopsSessionRef: {}, qaSessionRef: {}, devopsContextManifest: {}, qaContextManifest: {} };
   const launch = { card, stage, epoch: 1, pendingResume: { kind: "recovery" } };
   const spec = planStageSpec(launch, null, null, enabled);
   const result = spec.buildPrompt([{ path: "SKILL.md", text: "changed", hash: "hash" }], "document", null, null);
   expect(result.prompt.includes("简体中文")).toBe(enabled);
   expect(result.resumePrompt.includes("简体中文")).toBe(enabled);
  }
 });
});
