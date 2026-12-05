/**
 * Pure domain role tool blacklists for Herdchestra 3.
 *
 * Notice: OMP's built-in `todo` tool is removed across ALL managed roles
 * (`steward` and `worker`) — replaced by the shared `todo://` whiteboard.
 */

export const ROLE_BLACKLIST = {
	steward: new Set([
		"todo",
		"goal",
		"bash",
		"eval",
		"debug",
		"glob",
		"grep",
		"find",
		"lsp",
		"ast_grep",
		"ast_edit",
		"apply_patch",
		"security_scan",
		"github",
		"gitlab",
		"web_search",
		"task",
		"wait",
		"checkpoint",
		"rewind",
		"manage_skill",
		"memory_edit",
		"retain",
		"recall",
		"reflect",
		"learn",
		"todo_side",
	]),
	worker: new Set([
		"todo",
		"goal",
		"task",
		"todo_dispatch",
		"todo_resurrect",
		"todo_cancel",
		"todo_ack",
	]),
};

export function roleHasBlacklist(role) {
	return Boolean(ROLE_BLACKLIST[role]);
}

export function isToolBlacklisted(role, toolName) {
	return ROLE_BLACKLIST[role]?.has(toolName) ?? false;
}

export function computeToolSelection(infos, role, preserved = null) {
	const next = [];
	for (const { name } of infos) {
		if (!isToolBlacklisted(role, name) && (!preserved || preserved.has(name))) {
			next.push(name);
		}
	}
	if (preserved) {
		const available = new Set(next);
		next.length = 0;
		for (const name of preserved) {
			if (available.has(name)) next.push(name);
		}
	}
	return next;
}

export function selectionDrifted(active, blacklist, lastActive) {
	if (!active) return false;
	return active.some((name) => blacklist.has(name)) || lastActive.some((name) => !active.includes(name));
}
