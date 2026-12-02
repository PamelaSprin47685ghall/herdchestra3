/** Pure session-delta staging decisions used by the process registry. */
export function mergeDeltas(existing, incoming) {
	const bySeq = new Map();
	for (const item of existing) bySeq.set(item.seq, item);
	for (const item of incoming) bySeq.set(item.seq, item);
	return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function isPolicyRetry(staged, retryContext) {
	return Boolean(retryContext && staged && staged.prompt === retryContext.prompt && staged.systemPromptSig !== retryContext.systemPromptSig);
}

/** Compute the next staged delta envelope from host + engine deliveries. */
export function stageDeltas({ staged, unseen, pending, retryContext }) {
	let next = isPolicyRetry(staged, retryContext) ? staged : null;
	if (!Array.isArray(unseen)) {
		next = {
			baseline: unseen.baseline,
			deltas: mergeDeltas(unseen.deltas, pending),
			prompt: retryContext?.prompt ?? null,
			systemPromptSig: retryContext?.systemPromptSig ?? null,
		};
	} else if (unseen.length || pending.length) {
		next = {
			baseline: next?.baseline ?? null,
			deltas: mergeDeltas(next?.deltas ?? [], [...unseen, ...pending]),
			prompt: retryContext?.prompt ?? null,
			systemPromptSig: retryContext?.systemPromptSig ?? null,
		};
	} else if (next && retryContext) {
		next = { ...next, systemPromptSig: retryContext.systemPromptSig };
	}
	return next;
}

export function stagedMessage(staged, deltaText) {
	if (!staged) return undefined;
	if (staged.baseline !== null) {
		return {
			customType: "kanban-delta",
			content: `[Kanban baseline]\n${staged.baseline}${staged.deltas.length ? `\n${deltaText(staged.deltas)}` : ""}`,
			display: false,
			attribution: "agent",
		};
	}
	if (!staged.deltas.length) return undefined;
	return { customType: "kanban-delta", content: deltaText(staged.deltas), display: false, attribution: "agent" };
}
