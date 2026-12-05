// Persistent in-place tool-result shaker for completed Steward self-dispatched Workers.
//
// When a self-dispatched Worker (`W-xxx` with `model: "self"`) transitions to `completed`
// upon marking its Todo(s) `done`, shakes all intermediate toolResult messages between
// the `todo_dispatch` call and the `done` write in both `agent.state.messages` and
// `sessionManager` branch entries, then calls `sessionManager.rewriteEntries()` so the
// compaction is persisted to the `.jsonl` session file once and for all.

import { shakeMessagesForCompletedWorkers } from "../domain/shake-policy.mjs";
import { record } from "./diagnostics.mjs";

export async function shakeCompletedSelfWorkers({
	completedSelfWorkers = [],
	doneToolCallId = null,
	snapshot = null,
	ctx = null,
	session = null,
	agent = null,
	now = Date.now(),
} = {}) {
	if (!Array.isArray(completedSelfWorkers) || completedSelfWorkers.length === 0) {
		return { shakenCount: 0, tokensFreed: 0, shakenToolCallIds: [] };
	}

	const liveSession = session ?? ctx?.session ?? null;
	const manager = ctx?.sessionManager ?? liveSession?.sessionManager ?? null;
	const liveAgent = agent ?? liveSession?.agent ?? ctx?.agent ?? null;

	try {
		if (typeof liveSession?.settleInFlightMessagePersistence === "function") {
			await liveSession.settleInFlightMessagePersistence();
		}
	} catch (error) {
		record("self-shake", error);
	}

	const activeSelfDispatchIds = (snapshot?.workers ?? [])
		.filter((w) => w.status === "running" && (w.self === true || w.model === "self") && w.dispatchToolCallId)
		.map((w) => w.dispatchToolCallId);

	const branchEntries =
		manager?.getBranch?.() ??
		manager?.getBranchView?.() ??
		manager?.getEntries?.() ??
		[];
	const allEntries = manager?.getEntries?.();
	const combinedEntries =
		Array.isArray(allEntries) && allEntries !== branchEntries
			? [...branchEntries, ...allEntries]
			: branchEntries;
	const agentMessages = liveAgent?.state?.messages ?? [];

	const outcome = shakeMessagesForCompletedWorkers({
		completedWorkers: completedSelfWorkers,
		doneToolCallId,
		agentMessages,
		branchEntries: combinedEntries,
		protectedToolCallIds: activeSelfDispatchIds,
		now,
	});

	if (outcome.shakenCount > 0) {
		try {
			if (typeof manager?.rewriteEntries === "function") {
				await manager.rewriteEntries();
			}
			if (typeof liveSession?.closeCodexProviderSessionsForHistoryRewrite === "function") {
				liveSession.closeCodexProviderSessionsForHistoryRewrite();
			}
		} catch (error) {
			record("self-shake", error);
		}
	}

	return outcome;
}
