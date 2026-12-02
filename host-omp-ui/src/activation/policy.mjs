// Pure policy normalization for host hook payloads.
//
// A hook payload plus the host's *reading* of its own state goes in; a station
// meta patch comes out. No host object is touched here, so every rule below is
// testable without an omp session and the wiring stays mechanical.

/**
 * Normalize the effort selectors a model offers.
 *
 * @param {unknown} selectors raw `getAvailableEffortSelectors()` reading
 * @param {{ reasoning?: unknown } | null | undefined} model current model record
 * @returns {string[] | undefined} levels, `[]` when the model declares
 *   `reasoning: false` (authoritative), `undefined` when unknown
 */
export function normalizeThinkingLevels(selectors, model) {
	if (Array.isArray(selectors) && selectors.length > 0) {
		return selectors.filter((level) => typeof level === "string");
	}
	// Empty is authoritative only when the current model explicitly declares
	// reasoning: false. Otherwise leave thinkingLevels untouched so the
	// adapter's hydrated multi-level list keeps the slider.
	if (model && typeof model === "object" && model.reasoning === false) return [];
	return undefined;
}

/**
 * Whether a hook context is the process's main session. An in-process subagent
 * loads the extension too and must never own the web surface.
 *
 * @param {{ agent?: { kind?: string } } | null | undefined} ctx
 */
export function isMainSession(ctx) {
	return Boolean(ctx) && (!ctx.agent?.kind || ctx.agent.kind === "main");
}

/** The model a `model_change`-family payload names. */
export function modelFromEvent(event) {
	return event?.model ?? event;
}

/** Meta patch for a model change; `levels` is appended only when known. */
export function modelMetaPatch(model, levels) {
	return { model, ...(levels !== undefined ? { thinkingLevels: levels } : {}) };
}

/** Meta patch for a thinking-level change; `levels` is appended only when known. */
export function thinkingMetaPatch(event, levels) {
	return {
		thinkingLevel: event?.level ?? event?.thinkingLevel,
		...(levels !== undefined ? { thinkingLevels: levels } : {}),
	};
}
