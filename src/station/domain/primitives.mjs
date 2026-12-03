// Pure value helpers for Herdchestra 3 core domain. Zero imports.

export const DEFAULT_MODEL = "anthropic/claude-sonnet-4-6";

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

export function normalizeModel(value) {
	const trimmed = trimOrNull(value);
	if (!trimmed || trimmed.toLowerCase() === "default") return null;
	return trimmed;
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

export function normalizeEstimate(value) {
	if (value === undefined || value === null || value === "") return null;
	const n = typeof value === "string" && /^\d+(?:\.\d+)?m$/.test(value.trim()) ? Number(value.trim().slice(0, -1)) : value;
	return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

export function timeAppraisal(card, end = card.finishedAt) {
	if (!card.estimatedMinutes || typeof card.startedAt !== "number" || typeof end !== "number") return null;
	const elapsed = Math.max(0, end - card.startedAt) / 60000;
	const ratio = elapsed / card.estimatedMinutes;
	return `elapsed: ${elapsed.toFixed(1)}m vs est: ${card.estimatedMinutes}m (${ratio.toFixed(2)}x, ${ratio <= 1 ? "on-budget" : "over-budget"})`;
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

function cloneDeliverables(item) {
	return Object.fromEntries(["devopsDeliverable", "qaDeliverable"].filter((key) => item[key]).map((key) => [key, { ...item[key], siblings: [...(item[key].siblings ?? [])] }]));
}

export function cloneTriageItem(item) {
	return {
		...item,
		...cloneDeliverables(item),
		scope: Array.isArray(item.scope) ? [...item.scope] : [],
	};
}

export function cloneCard(card) {
	return {
		...card,
		...cloneDeliverables(card),
		...(card.devopsContextManifest ? { devopsContextManifest: { ...card.devopsContextManifest } } : {}),
		...(card.qaContextManifest ? { qaContextManifest: { ...card.qaContextManifest } } : {}),
		guards: Array.isArray(card.guards) ? [...card.guards] : [],
		checks: Array.isArray(card.checks) ? [...card.checks] : [],
		scope: Array.isArray(card.scope) ? [...card.scope] : [],
		sourceTriageIds: Array.isArray(card.sourceTriageIds) ? [...card.sourceTriageIds] : [],
		...(card.devopsSessionRef ? { devopsSessionRef: { ...card.devopsSessionRef } } : {}),
		...(card.qaSessionRef ? { qaSessionRef: { ...card.qaSessionRef } } : {}),
		...(card.qaChronicleCursor ? { qaChronicleCursor: { ...card.qaChronicleCursor } } : {}),
		...(card.lastResurrection ? { lastResurrection: { ...card.lastResurrection } } : {}),
		...(card.pendingResume ? { pendingResume: { ...card.pendingResume } } : {}),
		...(card.pendingFileChanges ? { pendingFileChanges: card.pendingFileChanges.map((change) => ({ ...change })) } : {}),
		...(card.contextUsage ? { contextUsage: { ...card.contextUsage } } : {}),
	};
}
