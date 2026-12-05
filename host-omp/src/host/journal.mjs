// Official OMP `.jsonl` session journal adapter for Herdchestra 3.
//
// Zero `.kanban/` sidecar directory: every whiteboard snapshot is stored as a
// `herdchestra3:state` CustomEntry on the root Steward session's `.jsonl`.

export const JOURNAL_CUSTOM_TYPE = "herdchestra3:state";

export function readSessionJournal(sessionManager) {
	if (!sessionManager) return { branchEntries: [], allEntries: [] };
	let branchEntries = [];
	let allEntries = [];
	try {
		branchEntries = sessionManager.getBranchView?.() ?? sessionManager.getBranch?.() ?? [];
	} catch {
		branchEntries = [];
	}
	try {
		allEntries = sessionManager.getEntries?.() ?? branchEntries;
	} catch {
		allEntries = branchEntries;
	}
	return {
		branchEntries: Array.isArray(branchEntries) ? branchEntries : [],
		allEntries: Array.isArray(allEntries) ? allEntries : [],
	};
}

/**
 * Append a `herdchestra3:state` custom entry to the owning Steward session's
 * official `.jsonl` journal (reopening off-screen if the live manager switched).
 */
export function appendSessionJournal({ manager, sessionId, file, pi }, entry) {
	if (manager && typeof manager.appendCustomEntry === "function") {
		const currentId = typeof manager.getSessionId === "function" ? manager.getSessionId() : sessionId;
		if (!sessionId || currentId === sessionId) {
			manager.appendCustomEntry(JOURNAL_CUSTOM_TYPE, entry);
			manager.flushSync?.();
			return Promise.resolve(true);
		}
		if (!file || typeof manager.constructor?.open !== "function") return Promise.resolve(false);
		return (async () => {
			const target = await manager.constructor.open(file, undefined, undefined, {
				throwIfMissing: true,
				suppressBreadcrumb: true,
			});
			try {
				target.appendCustomEntry(JOURNAL_CUSTOM_TYPE, entry);
				target.flushSync?.();
				return true;
			} finally {
				await target.close?.();
			}
		})();
	}
	if (typeof pi?.appendEntry === "function") {
		pi.appendEntry(JOURNAL_CUSTOM_TYPE, entry);
		return Promise.resolve(true);
	}
	return Promise.resolve(false);
}
