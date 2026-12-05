/** Role-specific model tool surfaces; `todo://` replaces the built-in `todo` tool. */
const STEWARD_TOOLS = new Set([
	"read",
	"edit",
	"write",
	"todo_dispatch",
	"todo_resurrect",
	"todo_cancel",
	"todo_ack",
	"ask",
	"report_issue",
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
	return role === "steward" ? !STEWARD_TOOLS.has(name) : role === "worker" && WORKER_DENIED_TOOLS.has(name);
}

export function computeToolSelection(infos, role, preserved = null) {
	if (preserved) {
		const available = new Set(infos.map(({ name }) => name));
		return [...preserved].filter((name) => available.has(name) && !isToolDenied(role, name));
	}
	const next = [];
	for (const { name } of infos) {
		if (!isToolDenied(role, name)) next.push(name);
	}
	return next;
}

export function selectionDrifted(active, role, lastActive) {
	if (!active) return false;
	return active.some((name) => isToolDenied(role, name)) || lastActive.some((name) => !active.includes(name));
}
