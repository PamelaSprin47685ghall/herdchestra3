// What a session hands the browser.
//
// Reading the live adapter and the session context is I/O; the shapes below are
// what `station.on*` and the bootstrap snapshot expect. Keeping them here means
// the composition root only binds, and no frame shape is invented at a call site.

export async function hydrateStation(station, adapter, ctx) {
	station.onSessionHydrate?.(adapter.sessionInfo(), adapter.branch());
	station.onUsageUpdate?.(adapter.contextUsage() ?? adapter.usage());
	station.onMetaUpdate?.({
		model: adapter.currentModel(),
		thinkingLevel: adapter.thinkingLevel(),
		thinkingLevels: adapter.thinkingLevels(),
		modes: adapter.modes(),
	});
	station.onModelsUpdate?.(adapter.models());
	station.onSessionsUpdate?.(await adapter.listProjectSessions(ctx.cwd));
}

// What a session switch hands the browser: the adapter's reading, with the live
// context filling any gap the adapter cannot see.
export function sessionEnvelope(adapter, ctx) {
	const session = adapter.sessionInfo();
	return {
		...session,
		cwd: session?.cwd ?? ctx?.cwd,
		sessionDir: ctx?.sessionManager?.getSessionDir?.(),
	};
}

export function createBootstrapSnapshot({ station, adapter, ctx }) {
	return async () => {
		const snap = station.snapshot();
		const sessionDir = ctx.sessionManager?.getSessionDir?.();
		snap.session = { ...snap.session, cwd: snap.session?.cwd ?? ctx.cwd, sessionDir };
		if (!snap.sessions?.length) snap.sessions = await adapter.listProjectSessions(ctx.cwd);
		return snap;
	};
}
