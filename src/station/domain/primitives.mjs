// Pure value helpers for Herdchestra 3 core domain. Zero imports.

export function isPlainObject(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function isNonEmptyString(value) {
	return typeof value === "string" && value.trim().length > 0;
}

export function trimOrNull(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export function normalizeStringList(value) {
	if (!Array.isArray(value)) return [];
	const out = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const trimmed = entry.trim();
		if (trimmed.length > 0) out.push(trimmed);
	}
	return out;
}

export function ok(data = {}) {
	return { ok: true, ...data };
}

export function failure(code, message, details = undefined) {
	const out = { ok: false, code, message };
	if (details !== undefined) out.details = details;
	return out;
}

export function formatId(prefix, seq) {
	return `${prefix}-${String(seq).padStart(3, "0")}`;
}

export function summarizeTitle(text, maxLen = 72) {
	const firstLine = String(text ?? "")
		.replace(/\r?\n+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!firstLine) return "(untitled)";
	if (firstLine.length <= maxLen) return firstLine;
	return `${firstLine.slice(0, maxLen - 1)}…`;
}

export function cloneTriageItem(item) {
	return {
		...item,
		scope: Array.isArray(item.scope) ? [...item.scope] : [],
	};
}

export function cloneCard(card) {
	return {
		...card,
		guards: Array.isArray(card.guards) ? [...card.guards] : [],
		checks: Array.isArray(card.checks) ? [...card.checks] : [],
		scope: Array.isArray(card.scope) ? [...card.scope] : [],
		sourceTriageIds: Array.isArray(card.sourceTriageIds) ? [...card.sourceTriageIds] : [],
	};
}
