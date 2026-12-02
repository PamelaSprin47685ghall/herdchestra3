/**
 * Pure domain logic for tool-gate role/protocol/write-path policy decisions.
 *
 * Separates pure tool blacklisting, role-based capability decisions, and
 * description transformations from host interception mechanics.
 */

/** Tool blacklists by role: tools explicitly forbidden for each role. */
export const ROLE_BLACKLIST = {
	steward: new Set([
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
		"kanban_propose",
		"kanban_finish",
		"kanban_verdict",
	]),
	devops: new Set(["task", "kanban_triage_apply", "kanban_cancel", "kanban_resurrect", "kanban_verdict"]),
	qa: new Set([
		"edit",
		"write",
		"ast_edit",
		"apply_patch",
		"manage_skill",
		"task",
		"kanban_triage_apply",
		"kanban_cancel",
		"kanban_resurrect",
		"kanban_finish",
	]),
};

/** True when this role has an explicit blacklist (not 'external'). */
export function roleHasBlacklist(role) {
	return Boolean(ROLE_BLACKLIST[role]);
}

/** True when this tool name is blacklisted for the given role. */
export function isToolBlacklisted(role, toolName) {
	return ROLE_BLACKLIST[role]?.has(toolName) ?? false;
}

/**
 * Compute the next selection of active tools for this role, applying:
 * - blacklist filtering
 * - optional preserved-tool filtering (DevOps resurrection preserves enabled tools)
 */
export function computeToolSelection(infos, role, preserved = null) {
	const next = [];
	for (const { name } of infos) {
		if (!isToolBlacklisted(role, name) && (!preserved || preserved.has(name))) {
			next.push(name);
		}
	}
	// If preserving, re-order to match the preserved order
	if (preserved) {
		const available = new Set(next);
		next.length = 0;
		for (const name of preserved) {
			if (available.has(name)) next.push(name);
		}
	}
	return next;
}

/** True when the tool selection has drifted from the last known selection. */
export function selectionDrifted(active, blacklist, lastActive) {
	if (!active) return false;
	return active.some((name) => blacklist.has(name)) || lastActive.some((name) => !active.includes(name));
}
