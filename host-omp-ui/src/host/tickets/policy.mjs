// Pure policy for host tickets: model/effort resolution, plan-review choice
// translation, and the receipt shapes the web reads back.
//
// Everything here is a function of the host's *values*; nothing calls into a
// live session. The tickets read those values and pass them in.

export const THINKING_LEVELS = new Set(["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const PLAN_REVIEW_CHOICES = new Set(["execute", "compact", "keep", "refine", "save"]);
export const MAX_SURFACE_KEYS = 512;

function textOf(value) {
	if (typeof value === "string") return value;
	if (value === undefined || value === null) return "";
	return String(value);
}

/**
 * Translate a web-supplied plan-review choice into the stable id
 * `ctx.resolvePlanReview` accepts. The web renders the review's own labels.
 *
 * @param {string} requested label or id chosen in the browser
 * @param {{ options?: Array<{ label?: string, id?: string }> } | undefined} pending
 */
export function resolvePlanChoice(requested, pending) {
	if (typeof requested !== "string") return undefined;
	const raw = requested.trim();
	if (PLAN_REVIEW_CHOICES.has(raw)) return raw;
	const lower = raw.toLowerCase();
	if (PLAN_REVIEW_CHOICES.has(lower)) return lower;
	for (const option of Array.isArray(pending?.options) ? pending.options : []) {
		if (option?.label === requested || option?.id === requested) return option.id;
	}
	return undefined;
}

/**
 * Pick the model record a `provider/id` pair names out of the host's list or
 * resolver reading.
 *
 * @param {{ provider?: string, modelId?: unknown }} request
 * @param {{ list?: () => unknown[], resolve?: (spec: string) => unknown }} models
 */
export function resolveModel({ provider, modelId } = {}, models) {
	const id = textOf(modelId);
	if (!id) return null;
	let listed = [];
	try {
		listed = models?.list?.() ?? [];
	} catch {
		listed = [];
	}
	const list = Array.isArray(listed) ? listed : [];
	const same = list.find((model) => model && model.id === id && (!provider || model.provider === provider));
	if (same) return same;
	for (const spec of provider ? [`${provider}/${id}`, id] : [id]) {
		try {
			const resolved = models?.resolve?.(spec);
			if (resolved && (!provider || resolved.provider === provider)) return resolved;
		} catch {
			// Fall through to the next spelling.
		}
	}
	return null;
}

/**
 * The effort selectors a model offers, or `undefined` when the host has no
 * such reading (a host without the hook reports nothing, not "empty").
 */
export function normalizeEffortLevels(value) {
	if (!Array.isArray(value)) return undefined;
	return value.filter((item) => typeof item === "string");
}

// `extra` carries the host's current model/thinking reading; the effort
// selectors are appended once, and mirrored at the top level for the web
// receipt. Key order is part of the wire shape: extra, then thinkingLevels.
export function reportExtras(levels, extra) {
	const reported = {
		...extra,
		...(levels !== undefined ? { thinkingLevels: levels } : {}),
	};
	return {
		...(Object.keys(reported).length ? { reported } : {}),
		...(levels !== undefined ? { thinkingLevels: levels } : {}),
	};
}
