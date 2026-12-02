// Deterministic delta batching. The caller owns the pending frame and executes
// the returned emissions and scheduling decisions outside the domain layer.
export function mergeDelta(pending, frame) {
	const payload = frame?.payload;
	const mergeable = frame?.type === "transcript.delta" &&
		(payload?.kind === "text_delta" || payload?.kind === "thinking_delta");
	if (!mergeable) return { pending: null, emitted: pending ? [pending, frame] : [frame] };
	if (pending && pending.payload.kind === payload.kind &&
		pending.payload.messageId === payload.messageId &&
		pending.payload.blockIndex === payload.blockIndex) {
		return {
			pending: {
				...pending,
				seq: typeof frame.seq === "number" ? Math.max(pending.seq ?? 0, frame.seq) : pending.seq,
				payload: { ...pending.payload, delta: pending.payload.delta + (payload.delta ?? "") },
			},
			emitted: [],
		};
	}
	return {
		pending: { type: "transcript.delta", seq: frame.seq, payload: { ...payload } },
		emitted: pending ? [pending] : [],
	};
}
