// Pure planners projecting Worker execution specs, summaries, and entity deltas.

import { computeFactCoverage } from "./fact-coverage.mjs";
import { DEFAULT_MODEL, normalizeModel } from "./primitives.mjs";
import { buildWorkerPrompt, buildWorkerResumePrompt, withChinese } from "./prompts.mjs";
import { isBoardActive, shouldHoldRun } from "./steward-wake.mjs";
import { activeWorkerTodoSet, computeClosure, computeClosureDiff, computeReadyFrontier, unfinishedDepends } from "./todo-dag.mjs";
import { projectEntityForYaml, renderClosureYaml } from "./yaml-view.mjs";

export function planEffects(state, previous, { interactive, runningCount, persist, publish, snapshot, workerSpecs, wake, aborts }) {
	return {
		revision: state.revision,
		deltas: planDelta(previous, state),
		hold: shouldHoldRun(state, { interactive, runningCount }),
		persist,
		publish,
		snapshot,
		workerSpecs,
		wake,
		aborts,
	};
}

export function projectSummary(state, runningCount, usageField) {
	let factsOpen = 0;
	let factsCovered = 0;
	let factsDone = 0;
	for (const fact of state.facts) {
		const cov = computeFactCoverage(fact, state.todos);
		if (cov.status === "done") factsDone += 1;
		else if (cov.status === "covered") factsCovered += 1;
		else factsOpen += 1;
	}

	const todoById = new Map(state.todos.map((t) => [t.id, t]));
	const claimed = activeWorkerTodoSet(state.workers);
	const readySet = new Set(computeReadyFrontier(state));

	let todosReady = 0;
	let todosBlockedOnDep = 0;
	let todosInWorker = 0;
	let todosDone = 0;
	let todosBlocked = 0;
	for (const todo of state.todos) {
		if (todo.status === "done") todosDone += 1;
		else if (todo.status === "blocked") todosBlocked += 1;
		else if (claimed.has(todo.id)) todosInWorker += 1;
		else if (readySet.has(todo.id)) todosReady += 1;
		else if (unfinishedDepends(todo, todoById).length > 0) todosBlockedOnDep += 1;
	}

	let assumptionsOpen = 0;
	for (const a of state.assumptions) {
		if (!a.ack) assumptionsOpen += 1;
	}

	let workersQueued = 0;
	let workersRunning = 0;
	for (const w of state.workers) {
		if (w.status === "queued") workersQueued += 1;
		else if (w.status === "running") workersRunning += 1;
	}

	const counts = {
		facts: state.facts.length,
		factsOpen,
		factsCovered,
		factsDone,
		todos: state.todos.length,
		todosReady,
		todosBlockedOnDep,
		todosInWorker,
		todosDone,
		todosBlocked,
		assumptions: state.assumptions.length,
		assumptionsOpen,
		workers: state.workers.length,
		workersQueued,
		workersRunning,
		// Legacy numeric aliases kept harmlessly non-negative for generic status consumers
		triage: factsOpen + assumptionsOpen,
		todo: todosReady + todosBlockedOnDep,
		inProgress: workersRunning,
		inReview: 0,
		done: todosDone,
		blocked: todosBlocked,
	};

	return {
		revision: state.revision,
		counts,
		readyFrontier: [...readySet],
		turnTodosCreated: state.turnTodosCreated,
		resurrectionsThisTurn: state.resurrectionsThisTurn,
		limits: { ...state.limits },
		enginePaused: state.enginePaused,
		globalPause: state.globalPause,
		pauseReason: state.pauseReason,
		stewardState: state.steward.state,
		awaitingUser: state.steward.awaitingUser,
		runningCount,
		...usageField,
		active: isBoardActive(state),
	};
}

export function planWorkerSpec(launch, state, summary, signal, chinese = true, defaultModel = null) {
	const { worker, epoch, pendingResume } = launch;
	const closure = computeClosure(state, worker.todos);
	const nodes = closure.ok ? closure.nodes : [];
	const fullYaml = renderClosureYaml(nodes, state);
	const diff = computeClosureDiff(
		nodes,
		(node) => projectEntityForYaml(node.entity, state),
		worker.contextManifest ?? {},
	);
	const changedYaml =
		diff.changedNodes.length > 0
			? renderClosureYaml(diff.changedNodes, state)
			: "";

	const prompt = withChinese(buildWorkerPrompt(worker, fullYaml, summary), chinese);
	const resumePrompt =
		pendingResume && worker.sessionRef
			? withChinese(buildWorkerResumePrompt(worker, changedYaml), chinese)
			: null;
	const model = normalizeModel(worker.model) ?? normalizeModel(defaultModel) ?? DEFAULT_MODEL;
	const targetTodos = worker.todos.filter((id) => id.startsWith("T-"));

	return {
		id: `${worker.id}#${epoch}`,
		workerId: worker.id,
		role: "worker",
		epoch,
		todos: [...worker.todos],
		closureEntityIds: nodes.map((n) => n.id),
		label: `[${worker.id}] Worker (${targetTodos.join(", ")})`,
		prompt,
		resumePrompt,
		contextManifest: diff.manifest,
		allowResume: Boolean(resumePrompt && worker.sessionRef),
		sessionRef: worker.sessionRef ?? null,
		readOnly: false,
		model,
		signal,
	};
}

export function planDelta(previous, state) {
	if (previous === state) return [];
	const allOf = (s) => [...s.facts, ...s.todos, ...s.assumptions];
	const before = new Map(allOf(previous).map((item) => [item.id, projectEntityForYaml(item, previous)]));
	const after = new Map(allOf(state).map((item) => [item.id, projectEntityForYaml(item, state)]));
	const events = [];
	for (const id of new Set([...before.keys(), ...after.keys()])) {
		const a = before.get(id);
		const b = after.get(id);
		if (JSON.stringify(a) === JSON.stringify(b)) continue;
		events.push({
			id,
			op: !a ? "created" : !b ? "removed" : "updated",
			changes: b ?? null,
		});
	}
	return events;
}
