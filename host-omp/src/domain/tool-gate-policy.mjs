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

const WORKER_DENIED_TOOLS = new Set([
	"todo",
	"goal",
	"task",
	"todo_dispatch",
	"todo_resurrect",
	"todo_cancel",
	"todo_ack",
]);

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
