// Pure synchronous context-occupancy accounting.
//
// Facts tracked per card:
//   - measured watermark: provider-reported input (+cache) + output tokens of the
//     last request/response pair;
//   - pending chars: characters appended AFTER that measurement (never part of the
//     measured watermark, so nothing is counted twice);
//   - fixed header/tool-schema overhead, kept apart from the per-character density.
// Facts tracked per model (board level): tokens-per-char density calibrated from
// aligned consecutive requests (slope), clamped and 50/50 EMA smoothed.

export const FALLBACK_TOKENS_PER_CHAR = 0.3;
export const MIN_TOKENS_PER_CHAR = 0.15;
export const MAX_TOKENS_PER_CHAR = 0.8;

function nonNegativeFinite(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function positiveFinite(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function clampDensity(value) {
	return Math.min(MAX_TOKENS_PER_CHAR, Math.max(MIN_TOKENS_PER_CHAR, value));
}

/**
 * Normalize a flattened ({input, output, cacheRead, cacheWrite, total, cost}) or
 * Anthropic-style ({input_tokens, output_tokens, cache_read_input_tokens,
 * cache_creation_input_tokens}) usage payload. Returns null for unusable input.
 */
export function normalizeUsage(raw) {
	if (!raw || typeof raw !== "object") return null;
	const input = nonNegativeFinite(raw.input ?? raw.input_tokens);
	const output = nonNegativeFinite(raw.output ?? raw.output_tokens);
	const cacheRead = nonNegativeFinite(raw.cacheRead ?? raw.cache_read_input_tokens);
	const cacheWrite = nonNegativeFinite(raw.cacheWrite ?? raw.cache_creation_input_tokens);
	const total = nonNegativeFinite(raw.total ?? raw.total_tokens);
	const cost = typeof raw.cost === "number" && Number.isFinite(raw.cost) ? raw.cost : 0;
	const totalInput = input + cacheRead + cacheWrite;
	if (totalInput + output + total === 0) return null;
	return { input, output, cacheRead, cacheWrite, total, cost, totalInput };
}

function measuredWatermark(usage) {
	const sum = usage.totalInput + usage.output;
	return sum > 0 ? sum : usage.total;
}

function headerKeyOf(header) {
	if (header === undefined || header === null) return null;
	if (typeof header === "string") return header;
	try {
		return JSON.stringify(header);
	} catch {
		return null;
	}
}

function headerTokens(header, tokensPerChar) {
	if (header === undefined || header === null) return null;
	if (typeof header === "number") return nonNegativeFinite(header);
	if (typeof header === "string") return Math.ceil(header.length * tokensPerChar);
	if (typeof header === "object") {
		if (positiveFinite(header.tokens) !== null) return header.tokens;
		const chars = nonNegativeFinite(header.chars ?? header.bytes);
		if (chars > 0) return Math.ceil(chars * tokensPerChar);
		const key = headerKeyOf(header);
		return key ? Math.ceil(key.length * tokensPerChar) : null;
	}
	return null;
}

export function createContextUsageState() {
	return {
		model: null,
		contextWindow: null,
		measured: 0,
		hasMeasurement: false,
		pendingChars: 0,
		fixedOverheadTokens: 0,
		tokensPerChar: FALLBACK_TOKENS_PER_CHAR,
		usage: null,
		updatedAt: 0,
	};
}

export function createDensityEntry() {
	return { tokensPerChar: null, slopeSampled: false, lastSample: null };
}

/**
 * Fold one measured sample into per-card state and per-model density.
 * Returns { card, density } (inputs are never mutated), or null if the sample
 * carries no usable usage.
 *
 * sample: { usage, model, contextWindow, header, sentChars, pendingChars, now }
 *   sentChars    characters of messages sent in the measured request
 *   pendingChars characters appended after the measured request
 */
export function applyUsageSample(card, density, sample = {}) {
	const usage = normalizeUsage(sample.usage);
	if (!usage) return null;
	const base = card ?? createContextUsageState();
	const prev = density ?? createDensityEntry();
	const model = typeof sample.model === "string" && sample.model ? sample.model : base.model;
	const watermark = measuredWatermark(usage);
	const sentChars = nonNegativeFinite(sample.sentChars);
	const headerKey = headerKeyOf(sample.header);

	let tokensPerChar = prev.tokensPerChar;
	let slopeSampled = prev.slopeSampled;
	const last = prev.lastSample;
	if (
		last &&
		headerKey !== null &&
		last.headerKey === headerKey &&
		sentChars > last.chars &&
		usage.totalInput > last.totalInput
	) {
		const slope = (usage.totalInput - last.totalInput) / (sentChars - last.chars);
		if (Number.isFinite(slope) && slope > 0) {
			const clamped = clampDensity(slope);
			if (slopeSampled && positiveFinite(tokensPerChar) !== null) {
				tokensPerChar = tokensPerChar * 0.5 + clamped * 0.5;
			} else {
				tokensPerChar = clamped;
				slopeSampled = true;
			}
		}
	}
	if (positiveFinite(tokensPerChar) === null) {
		tokensPerChar = sentChars > 0 && usage.totalInput > 0 ? clampDensity(usage.totalInput / sentChars) : FALLBACK_TOKENS_PER_CHAR;
	}

	const header = headerTokens(sample.header, tokensPerChar);
	const fixedOverheadTokens =
		header !== null
			? header
			: sentChars > 0 && usage.totalInput > 0
				? Math.max(0, usage.totalInput - sentChars * tokensPerChar)
				: base.fixedOverheadTokens;

	const nextDensity = {
		tokensPerChar,
		slopeSampled,
		lastSample: sentChars > 0 ? { chars: sentChars, totalInput: usage.totalInput, headerKey } : last,
	};
	const nextCard = {
		model,
		contextWindow: positiveFinite(sample.contextWindow) ?? base.contextWindow,
		measured: watermark,
		hasMeasurement: true,
		pendingChars: nonNegativeFinite(sample.pendingChars),
		fixedOverheadTokens,
		tokensPerChar,
		usage: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, total: usage.total, cost: usage.cost },
		updatedAt: nonNegativeFinite(sample.now),
	};
	return { card: nextCard, density: nextDensity };
}

/** Character-only estimate: fixed header overhead + chars * density. Empty -> 0. */
export function charEstimate(card, chars) {
	const n = nonNegativeFinite(chars);
	if (n <= 0) return 0;
	const state = card ?? createContextUsageState();
	return Math.ceil(state.fixedOverheadTokens + n * state.tokensPerChar);
}

/**
 * Best-effort occupancy in tokens: measured watermark plus the pending
 * post-measurement estimate; when the caller also knows the whole transcript's
 * `chars`, never report less than the pure character estimate.
 */
export function estimateOccupancy(card, { chars = null } = {}) {
	const state = card ?? createContextUsageState();
	let best = 0;
	if (state.hasMeasurement) {
		best = state.measured + Math.ceil(state.pendingChars * state.tokensPerChar);
	}
	if (chars !== null) best = Math.max(best, charEstimate(state, chars));
	return best;
}

/** Compact projection for summaries; null when no measurement exists. */
export function summarizeContextUsage(card) {
	if (!card?.hasMeasurement) return null;
	const tokens = estimateOccupancy(card);
	const summary = { tokens, measured: card.measured, tokensPerChar: Number(card.tokensPerChar.toFixed(4)) };
	if (card.model) summary.model = card.model;
	if (card.contextWindow) {
		summary.contextWindow = card.contextWindow;
		summary.percent = Math.round((tokens / card.contextWindow) * 1000) / 10;
	}
	return summary;
}
