import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/index.mjs";
import { KanbanDelta } from "../../src/station/domain/kanban-delta.mjs";
import { renderYamlView } from "../../src/station/domain/yaml-view.mjs";
import { renderYamlView as reference } from "../../host-omp/src/host/yaml-view.mjs";
import { applyTriageFlatMap, beginUserTurn, createInitialBoardState, applyGoalOutcome, reconcileAbnormalExit } from "../../src/station/domain/card-fsm.mjs";
import { deserializeBoard, serializeBoard } from "../../src/station/domain/board-codec.mjs";
import { renderBaseline } from "../../host-omp/src/host/kanban-protocol.mjs";

const fallback = { skillSummary: (_id, _owner, title) => title };
import { buildDevOpsPrompt, buildQaPrompt } from "../../src/station/domain/prompts.mjs";

describe("YAML, resync and soft estimates", () => {
 test("renderer matches lite2", () => {
  const value = { list: [1, "yes", { nested: "line one\nline two" }], empty: [], absent: null };
  expect(renderYamlView(value)).toBe(reference(value));
 });
 test("evicted cursor and explicit reset request baselines once", async () => {
  const delta = new KanbanDelta();
  delta.subscribe("s", "*");
  for (let i = 0; i < 513; i++) delta.append(i, "index", "updated", {});
  expect(delta.drain("s").fullResync).toBe(true);
  expect(delta.drain("s")).toEqual([]);
  delta.markNeedsFullResync("s");
  expect(delta.drain("s").fullResync).toBe(true);
  const engine = createEngine();
  engine.subscribe("s", "*");
  engine.markNeedsFullResync("s");
  const result = engine.drainDeltas("s");
  expect(result.fullResync).toBe(true);
  expect(await renderBaseline(engine, fallback, result.baseline)).toContain("counts:");
  expect(engine.drainDeltas("s")).toEqual([]);
 });
 test("baseline respects UTF-8 byte budget for long titles", async () => {
  for (const title of ["估".repeat(80), "a".repeat(80), '"\\'.repeat(80)]) {
   const engine = createEngine();
   engine.station.onPauseToggle("soft");
   engine.station.onUserPrompt();
   engine.station.executeTriageApply({ emit: Array.from({ length: 24 }, (_, i) => ({ title: title + i, mission: "m", guards: ["g"], checks: ["c"] })) });
   engine.subscribe("s", "*");
   for (const card of engine.station.snapshot().cards.slice(0, 6)) engine.subscribe("s", card.id);
   engine.markNeedsFullResync("s");
   const result = engine.drainDeltas("s");
   const baseline = await renderBaseline(engine, fallback, result.baseline);
   expect(new TextEncoder().encode(baseline).length).toBeLessThanOrEqual(2048);
   expect(baseline).toContain("kanban://");
   expect(engine.drainDeltas("s")).toEqual([]);
  }
 });
 test("estimate persists and produces a soft terminal appraisal", () => {
  const initial = beginUserTurn(createInitialBoardState()).nextState;
  const created = applyTriageFlatMap(initial, { emit: [{ title: "A", mission: "M", guards: ["G"], checks: ["C"], review: false, estimatedMinutes: "10m" }], now: 0 });
  const card = { ...created.emitted[0], column: "in-progress", startedAt: 0 };
  expect(card.estimatedMinutes).toBe(10);
  expect(buildDevOpsPrompt(card, null).match(/Soft estimate/g)).toHaveLength(1);
  expect(buildQaPrompt(card, null).match(/Soft estimate/g)).toHaveLength(1);
  const state = { ...created.nextState, cards: [card] };
  const done = applyGoalOutcome(state, { cardId: card.id, epoch: card.epoch, outcome: "complete", deliverable: { text: "done" }, now: 372000 });
  expect(done.triageItem.body).toContain("elapsed: 6.2m vs est: 10m (0.62x, on-budget)");
  const abnormal = reconcileAbnormalExit(state, { cardId: card.id, epoch: card.epoch, stage: "devops", outcome: { ok: false, error: "boom" }, now: 372000 });
  expect(abnormal.card.report).toContain("elapsed: 6.2m vs est: 10m (0.62x, on-budget)");
  expect(abnormal.triageItem.body).toBe(abnormal.card.report);
  expect(deserializeBoard(serializeBoard(done.nextState), { now: 372000 }).state.cards[0].estimatedMinutes).toBe(10);
  const legacy = JSON.parse(serializeBoard(done.nextState));
  delete legacy.cards[0].estimatedMinutes;
  delete legacy.cards[0].createdAt;
  delete legacy.cards[0].updatedAt;
  const restored = deserializeBoard(legacy, { now: 12345 });
  expect(restored.ok).toBe(true);
  expect(restored.state.cards[0].createdAt).toBe(12345);
  expect(restored.state.cards[0].updatedAt).toBe(12345);
 });
});
