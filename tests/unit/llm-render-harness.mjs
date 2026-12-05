import { agentDefinition } from "../../host-omp/src/domain/task-runner-policy.mjs";
import { documentDescription } from "../../host-omp/src/domain/tool-document-policy.mjs";
import { computeToolSelection } from "../../host-omp/src/domain/tool-gate-policy.mjs";
import { createEngine } from "../../src/engine.mjs";
import { planWorkerSpec, projectSummary } from "../../src/station/domain/board-planners.mjs";
import { createInitialBoardState } from "../../src/station/domain/board-state.mjs";
import { computeFactCoverage } from "../../src/station/domain/fact-coverage.mjs";
import { buildStewardWakePrompt } from "../../src/station/domain/prompts.mjs";
import { projectEntityForYaml, renderDeltaFrame, renderFactCreatedDelta, renderYamlView } from "../../src/station/domain/yaml-view.mjs";

// Keep the input fixed so improvements are attributable to rendering, not fixture size.
export function measureLlmRenderBaseline() {
	const engine = createEngine({ clock: () => 1 });
	const fact = { id: "F-001", value: "Build it. Write docs." };
	const first = { id: "T-001", kind: "root", sourceFactId: fact.id, key: "Build it.", value: "Tests pass.", status: "pending", dependAll: [] };
	const second = { id: "T-002", kind: "root", sourceFactId: fact.id, key: "Write docs.", value: "Docs written.", status: "pending", dependAll: [first.id] };
	const worker = { id: "W-001", status: "running", todos: [first.id, second.id] };
	const state = { ...createInitialBoardState(), revision: 3, facts: [fact], todos: [first, second] };
	const running = { ...state, workers: [worker] };
	const summary = projectSummary(state, 0, {});
	const runningSummary = projectSummary(running, 1, {});
	const fresh = planWorkerSpec({ worker, epoch: 1 }, running, runningSummary, null);
	const resume = planWorkerSpec({
		worker: { ...worker, sessionRef: { agentId: "W-001-worker" } },
		epoch: 2,
		pendingResume: { kind: "resurrection" },
	}, running, runningSummary, null);
	const assumption = {
		id: "A-001", kind: "complete", fromWorkerId: worker.id, key: [first.id],
		value: "Built the feature.\n\nVerification: focused tests passed.",
	};
	const wakeState = { ...state, assumptions: [assumption] };
	const nudgeState = { ...state, todos: [first] };
	const schemaChars = new Map(engine.tools.map(({ name, description, parameters }) =>
		[name, JSON.stringify({ name, description, parameters }).length]));
	const { station } = engine;
	const steward = { role: "steward" };
	station.onPauseToggle("soft"); // Measure the tool result without launching a Worker.
	station.recordUserFact(fact.value);
	station.writeUri("todo://new:first/key", first.key, steward);
	station.writeUri("todo://new:first/value", first.value, steward);
	station.writeUri("todo://new:second/key", second.key, steward);
	station.writeUri("todo://new:second/value", second.value, steward);
	station.writeUri("todo://T-002/depend", first.id, steward);
	const dispatch = engine.tools.find(({ name }) => name === "todo_dispatch").execute(null, { todos: worker.todos });
	if (dispatch.isError) throw new Error(dispatch.content[0].text);
	const cases = [
		["R1 steward system prompt", 5350, engine.stewardSystemPrompt.length],
		["R2 worker fresh prompt", 460, fresh.prompt.length],
		["R3 worker resume prompt", 320, resume.resumePrompt.length],
		["R4 steward wake", 720, buildStewardWakePrompt(wakeState, {
			assumptions: wakeState.assumptions,
			frontierIds: [first.id],
			summary: projectSummary(wakeState, 0, {}),
		}).length],
		["R5 steward nudge", 510, buildStewardWakePrompt(nudgeState, {
			uncovered: [{ fact, coverage: computeFactCoverage(fact, nudgeState.todos) }],
			summary: projectSummary(nudgeState, 0, {}),
			nudge: true,
		}).length],
		["R6 input delta", 106, renderFactCreatedDelta(fact, 1).length],
		["R7 worker steer delta", 126, renderDeltaFrame([{
			entity: first.id, op: "updated", revision: 2, data: projectEntityForYaml(first, state),
		}]).length],
		["R8 resync baseline YAML", 558, renderYamlView({
			revision: state.revision,
			counts: summary.counts,
			entities: Object.fromEntries([fact, first, second].map((item) => [item.id, projectEntityForYaml(item, state)])),
		}).length],
		["R9 worker agent system prompt", 2880, agentDefinition(fresh).systemPrompt.length],
		["R10 tool catalog schema", 2700, [...schemaChars.values()].reduce((sum, chars) => sum + chars, 0)],
		["R12 dispatch confirmation", 85, dispatch.content[0].text.length],
	];
	for (const [role, schemaLimit, readLimit, mutationLimit] of [["steward", 2000, 70, 110], ["worker", 690, 55, 115]]) {
		const names = computeToolSelection(engine.tools, role);
		const roleSchemaChars = names.reduce((sum, name) => sum + schemaChars.get(name), 0);
		cases.push([`R10 ${role} schema subset`, schemaLimit, roleSchemaChars]);
		for (const name of ["read", "write", "edit"]) {
			cases.push([`R11 ${role}-${name}`, name === "read" ? readLimit : mutationLimit, documentDescription(role, name).length]);
		}
	}
	return cases.map(([name, limit, chars]) => ({ name, limit, chars, estimatedTokens: Math.ceil(chars * 0.3) }));
}
