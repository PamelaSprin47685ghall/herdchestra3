// Regression coverage for L1 deduplication of LLM-facing static text:
// facts stated once in the system prompt / worker contract must not be
// re-echoed verbatim in per-request tool description prefixes, tool schema
// parameter descriptions, or every wake prompt tail.
import { describe, expect, test } from "bun:test";
import { documentDescription } from "../../host-omp/src/domain/tool-document-policy.mjs";
import { createEngine } from "../../src/engine.mjs";
import { projectSummary } from "../../src/station/domain/board-planners.mjs";
import { createInitialBoardState } from "../../src/station/domain/board-state.mjs";
import { computeFactCoverage } from "../../src/station/domain/fact-coverage.mjs";
import { buildStewardWakePrompt, formatBoardBrief } from "../../src/station/domain/prompts.mjs";

describe("L1 LLM-facing deduplication", () => {
	test("file-tool description prefixes drop the whiteboard tutorial repeated in prompts", () => {
		for (const role of ["steward", "worker"]) {
			for (const name of ["read", "write", "edit"]) {
				const description = documentDescription(role, name);
				expect(description).not.toContain("YAML is read-only");
				expect(description).not.toContain("shared whiteboard");
				expect(description.length).toBeLessThanOrEqual(115);
			}
		}
		// Mechanism-relevant routing facts survive the compression.
		expect(documentDescription("steward", "write")).toContain("/key");
		expect(documentDescription("worker", "write")).toContain("todo://new:<slug>");
	});

	test("tool schema states closure-delivery semantics at most once per tool", () => {
		const engine = createEngine();
		for (const tool of engine.tools) {
			const haystack = [
				tool.description,
				...Object.values(tool.parameters.properties).map((p) => p.description ?? ""),
			].join("\n");
			const mentions = haystack.match(/closure/g)?.length ?? 0;
			expect(mentions).toBeLessThanOrEqual(1);
		}
	});

	test("wake prompt tail states duties once without re-explaining tool rules", () => {
		const fact = { id: "F-001", value: "Ship it." };
		const todo = { id: "T-001", kind: "root", sourceFactId: fact.id, key: "Ship it.", value: "Done.", status: "pending", dependAll: [] };
		const state = { ...createInitialBoardState(), facts: [fact], todos: [todo] };
		const wake = buildStewardWakePrompt(state, {
			uncovered: [{ fact, coverage: computeFactCoverage(fact, state.todos) }],
			summary: projectSummary(state, 0, {}),
			nudge: true,
		});
		expect(wake).not.toContain("Inspect evidence critically");
		expect(wake).not.toContain("todo_ack");
		// Completion duty (unique to the tail, absent from the system prompt) is preserved.
		expect(wake).toContain("all Facts & Todos are `done`");
	});

	test("worker Board Brief omits steward-only fact/assumption counters but keeps collaboration state", () => {
		const summary = {
			counts: {
				facts: 2, factsOpen: 1,
				todosReady: 3, todosBlockedOnDep: 1, todosInWorker: 2, todosDone: 4, todosBlocked: 0,
				assumptions: 5, assumptionsOpen: 2,
				workersRunning: 2, workersQueued: 1,
			},
			enginePaused: false,
			globalPause: false,
		};
		const workerBrief = formatBoardBrief(summary, "worker");
		expect(workerBrief).not.toContain("F:");
		expect(workerBrief).not.toContain("A(open");
		expect(workerBrief).toContain("T(ready:3");
		expect(workerBrief).toContain("W(run:2 q:1)");
		// Steward brief is unchanged in scope.
		expect(formatBoardBrief(summary)).toContain("F:1/2");
		expect(formatBoardBrief(summary)).toContain("A(open:2/5)");
	});
});
