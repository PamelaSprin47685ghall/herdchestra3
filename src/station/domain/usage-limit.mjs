// Provider usage-limit & rate-limit classifier for automatic circuit breaking.
//
// Detects 429 / 529 / overloaded / rate_limit / quota / billing / insufficient
// credit errors (including swallowed errors left on `session.state.error`),
// while passing through transient 500/502/503/504/timeout failures so a single
// flaky network blip does not freeze the entire board.

import { trimOrNull } from "./primitives.mjs";

const USAGE_LIMIT_PATTERNS = [
	/\b429\b/,
	/\b529\b/,
	/\boverloaded(?:_error)?\b/i,
	/\brate[\s_-]*limit(?:ed|s)?\b/i,
	/\btoo\s+many\s+requests\b/i,
	/\bquota\b/i,
	/\busage[\s_-]*limit\b/i,
	/\bbilling\b/i,
	/\binsufficient(?:[\s_-]*(?:quota|balance|credits?|funds))?\b/i,
	/\bcredit[\s_-]*balance\b/i,
	/\bexceeded\s+your\s+current\s+quota\b/i,
	/\bresource[\s_-]*exhausted\b/i,
];

const TRANSIENT_ONLY_PATTERN =
	/\b(?:500|502|503|504|bad\s+gateway|gateway\s+timeout|service\s+unavailable|econnreset|etimedout|timed?\s*out|network\s+error|socket\s+hang\s+up)\b/i;

function errorText(value) {
	if (!value) return null;
	if (typeof value === "string") return trimOrNull(value);
	if (value instanceof Error) return trimOrNull(value.message);
	if (typeof value === "object") {
		const parts = [
			value.message,
			value.error,
			value.code,
			value.status !== undefined ? String(value.status) : null,
			value.statusCode !== undefined ? String(value.statusCode) : null,
			value.type,
		]
			.map((part) => (typeof part === "string" ? part.trim() : ""))
			.filter(Boolean);
		return parts.length > 0 ? parts.join(" | ") : null;
	}
	return null;
}

/**
 * True when `error` indicates a provider usage/rate/quota/overload limit that
 * warrants pausing all concurrent cards rather than burning retries.
 */
export function isUsageLimitError(error) {
	const text = errorText(error);
	if (!text) return false;
	for (const pattern of USAGE_LIMIT_PATTERNS) {
		if (pattern.test(text)) return true;
	}
	if (TRANSIENT_ONLY_PATTERN.test(text)) return false;
	return false;
}

/**
 * Extract the most informative error text from a task runner result,
 * checking swallowed session errors (`sessionError` / `state.error`) as well
 * as direct `error` and `stderr`.
 */
export function extractSessionError(result) {
	if (!result || typeof result !== "object") return null;
	const candidates = [
		result.sessionError,
		result.state?.error,
		result.error,
		result.stderr,
	];
	for (const candidate of candidates) {
		const text = errorText(candidate);
		if (text && isUsageLimitError(text)) return text;
	}
	for (const candidate of candidates) {
		const text = errorText(candidate);
		if (text) return text;
	}
	return null;
}
