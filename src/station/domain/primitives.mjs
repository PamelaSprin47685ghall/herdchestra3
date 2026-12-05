// Pure value, ID, reference-list, and hashing helpers for Herdchestra 3 core domain.
// Zero imports, zero ambient effects.

export const DEFAULT_MODEL = "anthropic/claude-sonnet-4-6";

export const ENTITY_PREFIXES = Object.freeze(["F", "T", "A", "W"]);
const PREFIX_SET = new Set(ENTITY_PREFIXES);
const ENTITY_ID_RE = /^([FTAW])-0*([1-9]\d*)$/i;
const BARE_SEQ_RE = /^0*([1-9]\d*)$/;
const DRAFT_TOKEN_RE = /^new:([A-Za-z0-9._-]{1,64})$/;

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
	if (isSelfDispatchModel(trimmed)) return "self";
	return trimmed;
}

export function isSelfDispatchModel(value) {
	if (typeof value !== "string") return false;
	const norm = value.trim().toLowerCase();
	return norm === "self" || norm === "steward";
}

export function isSelfWorker(worker) {
	return Boolean(worker && (worker.self === true || isSelfDispatchModel(worker.model)));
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

export function parseEntityId(raw, defaultPrefix = null) {
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && defaultPrefix && PREFIX_SET.has(defaultPrefix)) {
		return { prefix: defaultPrefix, seq: raw, id: formatId(defaultPrefix, raw) };
	}
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	const match = ENTITY_ID_RE.exec(trimmed);
	if (match) {
		const prefix = match[1].toUpperCase();
		const seq = Number(match[2]);
		if (!Number.isSafeInteger(seq) || seq < 1) return null;
		return { prefix, seq, id: formatId(prefix, seq) };
	}
	if (defaultPrefix && PREFIX_SET.has(defaultPrefix)) {
		const bare = BARE_SEQ_RE.exec(trimmed);
		if (bare) {
			const seq = Number(bare[1]);
			if (Number.isSafeInteger(seq) && seq >= 1) {
				return { prefix: defaultPrefix, seq, id: formatId(defaultPrefix, seq) };
			}
		}
	}
	return null;
}

export function parseDraftToken(raw) {
	if (typeof raw !== "string") return null;
	const match = DRAFT_TOKEN_RE.exec(raw.trim());
	return match ? `new:${match[1]}` : null;
}

/**
 * Parse an ID reference list from an array or plain text (JSON array, comma/newline/space separated).
 * Supports canonical IDs (`F-001`, `T-002`, `A-003`), bare positive integers (resolved with `defaultPrefix`),
 * and optional `new:<slug>` session-local draft tokens.
 */
export function parseRefTokens(raw, { defaultPrefix = "T", allowDraft = false, allowedPrefixes = null } = {}) {
	let items = [];
	if (Array.isArray(raw)) {
		items = raw;
	} else if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return ok({ ids: [] });
		if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
			try {
				const parsed = JSON.parse(trimmed);
				if (Array.isArray(parsed)) items = parsed;
				else items = trimmed.slice(1, -1).split(/[\s,;]+/).filter(Boolean);
			} catch {
				items = trimmed.slice(1, -1).split(/[\s,;]+/).filter(Boolean);
			}
		} else {
			items = trimmed.split(/[\s,;]+/).filter(Boolean);
		}
	} else {
		return failure("INVALID_REFS", "Expected a reference list string or array.");
	}

	const allowed = allowedPrefixes ? new Set(allowedPrefixes) : null;
	const seen = new Set();
	const ids = [];
	for (const entry of items) {
		if (allowDraft) {
			const draft = parseDraftToken(entry);
			if (draft) {
				if (!seen.has(draft)) {
					seen.add(draft);
					ids.push(draft);
				}
				continue;
			}
		}
		const parsed = parseEntityId(entry, defaultPrefix);
		if (!parsed) {
			return failure("INVALID_REF_ID", `Invalid entity reference "${String(entry)}".`, { ref: entry });
		}
		if (allowed && !allowed.has(parsed.prefix)) {
			return failure("FORBIDDEN_REF_PREFIX", `Entity "${parsed.id}" is not allowed here (expected ${[...allowed].join("/")}).`, { id: parsed.id });
		}
		if (!seen.has(parsed.id)) {
			seen.add(parsed.id);
			ids.push(parsed.id);
		}
	}
	return ok({ ids });
}

/** Pure deterministic 64-bit FNV-1a hex digest for manifest change detection (zero Node imports). */
export function fnv1a64(text) {
	const str = String(text ?? "");
	let hash = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (let i = 0; i < str.length; i += 1) {
		hash ^= BigInt(str.charCodeAt(i));
		hash = (hash * prime) & mask;
	}
	return hash.toString(16).padStart(16, "0");
}

export function summarizeTitle(text, maxLen = 72) {
	const firstLine = String(text ?? "")
		.replace(/\r?\n+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!firstLine) return "(empty)";
	if (firstLine.length <= maxLen) return firstLine;
	return `${firstLine.slice(0, maxLen - 1)}…`;
}

export function cloneFact(fact) {
	return { ...fact };
}

export function cloneTodo(todo) {
	return {
		...todo,
		key: Array.isArray(todo.key) ? [...todo.key] : todo.key,
		dependAll: Array.isArray(todo.dependAll) ? [...todo.dependAll] : [],
	};
}

export function cloneAssumption(item) {
	return {
		...item,
		key: Array.isArray(item.key) ? [...item.key] : [],
	};
}

export function cloneWorker(worker) {
	return {
		...worker,
		todos: Array.isArray(worker.todos) ? [...worker.todos] : [],
		...(worker.self ? { self: true } : {}),
		...(worker.dispatchToolCallId ? { dispatchToolCallId: worker.dispatchToolCallId } : {}),
		...(worker.sessionRef ? { sessionRef: { ...worker.sessionRef } } : {}),
		...(worker.contextManifest ? { contextManifest: { ...worker.contextManifest } } : {}),
		...(worker.contextUsage ? { contextUsage: { ...worker.contextUsage } } : {}),
	};
}
