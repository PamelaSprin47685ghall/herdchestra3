// Pure TUI fence decisions: which surface needs a fence, and how captured host
// handles fold into the station's fence status record.
//
// No imports: this module is a value function over a context shape, and the
// station domain must stay free of host and transport dependencies.

/** A main interactive TUI session is the only surface that carries a fence. */
export function isTuiSurface(ctx) {
	return Boolean(ctx) && ctx.mode === "tui" && Boolean(ctx.hasUI) && ctx.agent?.kind !== "sub";
}

/** The empty fence record a fresh runtime starts from. */
export function initialFence(modules) {
	return {
		composerCaptured: false,
		tuiCaptured: false,
		editorInstalled: false,
		uiDecorated: false,
		surfaceWatcherActive: false,
		moduleErrors: modules?.errors ? [...modules.errors] : ["tui-modules-unavailable"],
	};
}

/** Fold a fresh capture into the fence record. Returns the same object. */
export function applyCapture(fence, captured, { editorBound = false } = {}) {
	if (!fence) return fence;
	fence.composerCaptured = Boolean(captured?.composer);
	fence.tuiCaptured = Boolean(captured?.surface || captured?.shell);
	fence.editorInstalled = Boolean(editorBound || fence.editorInstalled);
	return fence;
}
