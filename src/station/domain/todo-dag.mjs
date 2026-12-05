// Dual-DAG topology (Justification `key` DAG + Execution `depend` DAG),
// Ready Frontier computation, and Transitive Closure (`for` closure) compiler.

import { failure, fnv1a64, ok } from "./primitives.mjs";

export function unfinishedDepends(todo, todoById) {
	if (!Array.isArray(todo?.dependAll) || todo.dependAll.length === 0) return [];
	return todo.dependAll.filter((depId) => todoById.get(depId)?.status !== "done");
}

/**
 * Check whether setting `candidateId`'s justification `key` to `candidateRefs`
 * creates a cycle in the epistemic justification graph over Todos and Assumptions.
 */
export function hasKeyCycle(candidateId, candidateRefs, todos, assumptions = []) {
	if (!Array.isArray(candidateRefs) || candidateRefs.length === 0) return false;
	const todoById = new Map(todos.map((t) => [t.id, t]));
	const assumptionById = new Map(assumptions.map((a) => [a.id, a]));
	const visited = new Set();
	const stack = [...candidateRefs];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === candidateId) return true;
		if (visited.has(current)) continue;
		visited.add(current);
		const t = todoById.get(current);
		if (t && Array.isArray(t.key)) {
			for (const next of t.key) stack.push(next);
			continue;
		}
		const a = assumptionById.get(current);
		if (a && Array.isArray(a.key)) {
			for (const next of a.key) stack.push(next);
		}
	}
	return false;
}

/**
 * Check whether setting `candidateId`'s `dependAll` to `candidateDeps`
 * creates a cycle in the execution dependency graph over Todos.
 */
export function hasDependCycle(candidateId, candidateDeps, todos) {
	if (!Array.isArray(candidateDeps) || candidateDeps.length === 0) return false;
	const todoById = new Map(todos.map((t) => [t.id, t]));
	const visited = new Set();
	const stack = [...candidateDeps];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === candidateId) return true;
		if (visited.has(current)) continue;
		visited.add(current);
		const t = todoById.get(current);
		if (t && Array.isArray(t.dependAll)) {
			for (const next of t.dependAll) stack.push(next);
		}
	}
	return false;
}

/** Set of Todo IDs currently claimed by queued or running Workers. */
export function activeWorkerTodoSet(workers = []) {
	const claimed = new Set();
	for (const worker of workers) {
		if (worker.status !== "queued" && worker.status !== "running") continue;
		for (const id of worker.todos) {
			if (id.startsWith("T-")) claimed.add(id);
		}
	}
	return claimed;
}

/**
 * Ready Frontier: pending Todos whose unfinished `depend` list is empty
 * and that are not currently assigned to an active Worker.
 */
export function computeReadyFrontier(state) {
	const todoById = new Map(state.todos.map((t) => [t.id, t]));
	const claimed = activeWorkerTodoSet(state.workers);
	const ready = [];
	for (const todo of state.todos) {
		if (todo.status !== "pending") continue;
		if (claimed.has(todo.id)) continue;
		if (unfinishedDepends(todo, todoById).length === 0) {
			ready.push(todo.id);
		}
	}
	return ready;
}

export function buildEntityIndex(state) {
	const map = new Map();
	for (const f of state.facts) map.set(f.id, { type: "fact", entity: f });
	for (const t of state.todos) map.set(t.id, { type: "todo", entity: t });
	for (const a of state.assumptions) map.set(a.id, { type: "assumption", entity: a });
	return map;
}

/**
 * Compute the topological transitive closure ("for 闭包") of `targetIds`
 * across all upstream justification (`key` / `sourceFactId`) edges and intra-batch
 * dependency edges, ordered roots-first with duplicates removed.
 */
export function computeClosure(state, targetIds) {
	if (!Array.isArray(targetIds) || targetIds.length === 0) {
		return failure("EMPTY_TODOS", "At least one entity ID is required.");
	}
	const index = buildEntityIndex(state);
	for (const id of targetIds) {
		if (!index.has(id)) {
			return failure("ENTITY_NOT_FOUND", `Unknown entity "${id}".`, { id });
		}
	}
	const targetSet = new Set(targetIds);
	const visited = new Set();
	const visiting = new Set();
	const ordered = [];

	function visit(id) {
		if (visited.has(id) || visiting.has(id)) return;
		const entry = index.get(id);
		if (!entry) return;
		visiting.add(id);
		const { type, entity } = entry;
		if (type === "todo") {
			if (entity.kind === "root" && entity.sourceFactId) {
				visit(entity.sourceFactId);
			} else if (Array.isArray(entity.key)) {
				for (const refId of entity.key) visit(refId);
			}
			if (Array.isArray(entity.dependAll)) {
				for (const depId of entity.dependAll) {
					if (targetSet.has(depId)) visit(depId);
				}
			}
		} else if (type === "assumption" && Array.isArray(entity.key)) {
			for (const refId of entity.key) visit(refId);
		}
		visiting.delete(id);
		visited.add(id);
		ordered.push({ id, type, entity });
	}

	for (const id of targetIds) visit(id);
	return ok({ nodes: ordered, ids: ordered.map((n) => n.id) });
}

export function computeClosureDiff(nodes, projectNode, priorManifest = {}) {
	const manifest = {};
	const changedNodes = [];
	for (const node of nodes) {
		const projected = projectNode(node);
		const hash = fnv1a64(JSON.stringify(projected));
		manifest[node.id] = hash;
		if (priorManifest?.[node.id] !== hash) {
			changedNodes.push({ ...node, projected });
		}
	}
	return { manifest, changedNodes };
}
