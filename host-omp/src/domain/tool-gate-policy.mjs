import { isTodoPath, pathTargets, unwrapPath } from "./tool-document-policy.mjs";

/** Role-specific model tool surfaces; `todo://` replaces the built-in `todo` tool. */
const STEWARD_DENIED_TOOLS = new Set([
	"todo",
	"task",
	"todo_side",
]);

/** Steward orchestration tools that stay active whenever registered. */
const STEWARD_REQUIRED_TOOLS = new Set([
	"todo_dispatch",
	"todo_resurrect",
	"todo_cancel",
	"todo_ack",
]);

/** Tools Steward can invoke without an active self-dispatched Worker slot (`model: "self"`). */
const STEWARD_ORCHESTRATION_TOOLS = new Set([
	"todo_dispatch",
	"todo_resurrect",
	"todo_cancel",
	"todo_ack",
	"goal",
	"ask",
	"report_issue",
	"wait",
]);

const FILE_TOOLS = new Set(["read", "edit", "write"]);

const WORKER_DENIED_TOOLS = new Set([
	"todo",
	"goal",
	"task",
	"todo_dispatch",
	"todo_resurrect",
	"todo_cancel",
	"todo_ack",
]);

const NON_COMPLETING_GOAL_OPS = new Set([
	"create",
	"get",
	"pause",
	"resume",
	"drop",
]);

function summarizeInline(text, maxLen = 100) {
	const single = String(text ?? "").replace(/\s+/g, " ").trim();
	if (!single) return "";
	return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
}

export function isGoalCompletionCall(name, params) {
	if (name !== "goal") return false;
	const op = typeof params?.op === "string" ? params.op.trim().toLowerCase() : "";
	return !NON_COMPLETING_GOAL_OPS.has(op);
}

export function isSelfWorkerSlot(worker) {
	if (!worker || typeof worker !== "object") return false;
	if (worker.self === true) return true;
	const model = typeof worker.model === "string" ? worker.model.trim().toLowerCase() : "";
	return model === "self" || model === "steward";
}

export function hasActiveSelfWorker(snapshot) {
	if (!snapshot || !Array.isArray(snapshot.workers)) return false;
	return snapshot.workers.some(
		(worker) => (worker.status === "running" || worker.status === "queued") && isSelfWorkerSlot(worker),
	);
}

/**
 * Enforces explicit self-dispatch (`todo_dispatch({ todos, model: "self" })`) before
 * Steward can invoke repository/shell/MCP execution tools.
 */
export function stewardSelfDispatchDenial(
	role,
	name,
	params,
	mode,
	snapshot,
	nativePaths = [],
	{ deferNativeEditInspection = false } = {},
) {
	if (role !== "steward" || !snapshot) return undefined;
	if (STEWARD_ORCHESTRATION_TOOLS.has(name)) return undefined;
	if (FILE_TOOLS.has(name)) {
		const paths = [...pathTargets(name, params, mode), ...nativePaths.map(unwrapPath)];
		if (paths.length > 0 && paths.every(isTodoPath)) return undefined;
		if (
			deferNativeEditInspection &&
			name === "edit" &&
			paths.length === 0 &&
			mode &&
			mode !== "magic" &&
			typeof params?.old_string !== "string"
		) {
			return undefined;
		}
	}
	if (hasActiveSelfWorker(snapshot)) return undefined;
	return `Steward must explicitly self-dispatch via todo_dispatch({ todos: ["T-xxx"], model: "self" }) before calling execution tool "${name}".`;
}

/**
 * Blocks closing `/goal` mode while the todo:// whiteboard still has unfinished work,
 * returning a concrete list of remaining items instead of letting `goal` complete.
 */
export function goalCompletionDenial(name, params, snapshot) {
	if (!isGoalCompletionCall(name, params) || !snapshot) return undefined;

	const pendingTodos = (snapshot.todos ?? []).filter((todo) => todo.status === "pending");
	const uncoveredFacts = (snapshot.facts ?? []).filter((fact) => !fact.covered);
	const openAssumptions = (snapshot.assumptions ?? []).filter((assumption) => !assumption.ack);
	const activeWorkers = (snapshot.workers ?? []).filter(
		(worker) => worker.status === "queued" || worker.status === "running",
	);

	if (
		pendingTodos.length === 0 &&
		uncoveredFacts.length === 0 &&
		openAssumptions.length === 0 &&
		activeWorkers.length === 0
	) {
		return undefined;
	}

	const lines = [
		"Cannot complete /goal mode yet; finish all remaining todo:// items first (goal mode remains active):",
	];

	if (pendingTodos.length > 0) {
		lines.push(`Pending todos (${pendingTodos.length}):`);
		for (const todo of pendingTodos) {
			const stateLabel = todo.inWorkerId
				? `in worker ${todo.inWorkerId}`
				: Array.isArray(todo.depend) && todo.depend.length > 0
					? `blocked on ${todo.depend.join(", ")}`
					: todo.ready
						? "ready"
						: "pending";
			const summary = summarizeInline(todo.value);
			lines.push(summary ? `- ${todo.id} [${stateLabel}]: ${summary}` : `- ${todo.id} [${stateLabel}]`);
		}
	}

	if (uncoveredFacts.length > 0) {
		lines.push(`Uncovered facts (${uncoveredFacts.length}):`);
		for (const fact of uncoveredFacts) {
			const snippets = Array.isArray(fact.uncoveredSnippets) && fact.uncoveredSnippets.length > 0
				? fact.uncoveredSnippets.map((item) => summarizeInline(item, 80)).filter(Boolean).join(" | ")
				: summarizeInline(fact.value, 80);
			lines.push(snippets ? `- ${fact.id}: ${snippets}` : `- ${fact.id}`);
		}
	}

	if (openAssumptions.length > 0) {
		lines.push(`Unacknowledged assumptions (${openAssumptions.length}):`);
		for (const assumption of openAssumptions) {
			const refs = Array.isArray(assumption.key) && assumption.key.length > 0 ? ` (${assumption.key.join(", ")})` : "";
			const summary = summarizeInline(assumption.value, 80);
			lines.push(
				summary
					? `- ${assumption.id} [${assumption.kind ?? "open"}]${refs}: ${summary}`
					: `- ${assumption.id} [${assumption.kind ?? "open"}]${refs}`,
			);
		}
	}

	if (activeWorkers.length > 0) {
		lines.push(`Active workers (${activeWorkers.length}):`);
		for (const worker of activeWorkers) {
			const todos = Array.isArray(worker.todos) && worker.todos.length > 0 ? `: ${worker.todos.join(", ")}` : "";
			lines.push(`- ${worker.id} [${worker.status}]${todos}`);
		}
	}

	return lines.join("\n");
}

export function isManagedToolRole(role) {
	return role === "steward" || role === "worker";
}

export function isToolDenied(role, name) {
	return role === "steward"
		? STEWARD_DENIED_TOOLS.has(name)
		: role === "worker" && WORKER_DENIED_TOOLS.has(name);
}

export function computeToolSelection(infos, role, preserved = null, active = null) {
	if (preserved) {
		const available = new Set(infos.map(({ name }) => name));
		return [...preserved].filter((name) => available.has(name) && !isToolDenied(role, name));
	}
	const activeSet = active ? new Set(active) : null;
	const next = [];
	for (const { name } of infos) {
		if (isToolDenied(role, name)) continue;
		if (role === "steward" && activeSet && !activeSet.has(name) && !STEWARD_REQUIRED_TOOLS.has(name)) {
			continue;
		}
		next.push(name);
	}
	return next;
}

export function selectionDrifted(active, role, lastActive) {
	if (!active) return false;
	return active.some((name) => isToolDenied(role, name)) || lastActive.some((name) => !active.includes(name));
}
