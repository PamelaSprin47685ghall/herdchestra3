// Usage accounting for the TUI status line.
//
// Pure helpers: deterministic, no I/O, no host access. The ledger holds
// mutable totals per session key (WeakMap, so a dropped session releases its
// totals). Cost is only ever read from the provider payload, never derived
// from tokens and a rate; usageLine renders a neutral "$" symbol (provider currency is not known).

/** Coerce a token or cost value to a finite number; nil and junk are zero. */
export function usageNumber(value) {
	if (typeof value === "number") return Number.isFinite(value) ? value : 0;
	if (value === undefined || value === null) return 0;
	const number = Number(value);
	return Number.isFinite(number) ? number : 0;
}

/** Return the first present field under any of the accepted aliases. */
export function usageField(usage, names) {
	if (!usage || typeof usage !== "object") return undefined;
	for (const name of names) {
		const value = usage[name];
		if (value !== undefined && value !== null) return value;
	}
	return undefined;
}

// A provider may report a total, component amounts, or both. The component
// sum is the fallback so a provider omitting `total` still reports its charge.
const COST_PARTS = [
	["input", "input_cost", "inputCost", "prompt"],
	["output", "output_cost", "outputCost", "completion"],
	["cacheRead", "cache_read", "cacheReadCost", "cache_read_cost"],
	["cacheWrite", "cache_write", "cacheWriteCost", "cache_write_cost"],
];

function costPartSum(cost) {
	let sum = 0;
	for (const names of COST_PARTS) {
		const value = usageField(cost, names);
		if (value !== undefined) sum += usageNumber(value);
	}
	return sum;
}

/** Read one call's charge from the payload; 0 when the provider reports none. */
export function usageCost(usage) {
	const cost = usage?.cost;
	if (typeof cost === "number") return usageNumber(cost);
	if (cost && typeof cost === "object") {
		const total = cost.total ?? usageField(cost, ["total_cost", "cost_total"]);
		if (total !== undefined) return usageNumber(total);
		return costPartSum(cost);
	}
	const totalCost = usageField(usage, ["total_cost", "totalCost", "cost_total"]);
	return totalCost !== undefined ? usageNumber(totalCost) : 0;
}

/** Normalize one provider usage payload (Anthropic / OpenAI / OMP shapes). */
export function usageSnapshot(usage) {
	return {
		input: usageNumber(usageField(usage, ["input", "input_tokens", "inputTokens", "prompt_tokens", "promptTokens"])),
		cacheRead: usageNumber(
			usageField(usage, ["cacheRead", "cache_read", "cache_read_input_tokens", "cacheReadInputTokens"]),
		),
		cacheWrite: usageNumber(
			usageField(usage, ["cacheWrite", "cache_write", "cache_creation_input_tokens", "cacheCreationInputTokens"]),
		),
		output: usageNumber(
			usageField(usage, ["output", "output_tokens", "outputTokens", "completion_tokens", "completionTokens"]),
		),
		cost: usageCost(usage),
	};
}

export function zeroUsage() {
	return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 };
}

export function totalInput(snapshot) {
	return snapshot.input + snapshot.cacheRead + snapshot.cacheWrite;
}

/** Cache reads as a percentage of all input tokens. */
export function cacheRate(snapshot) {
	const total = totalInput(snapshot);
	return total > 0 ? 100 * (snapshot.cacheRead / total) : 0;
}

export function kFormat(tokens) {
	return `${(tokens / 1000).toFixed(1)}k`;
}

/** Add one snapshot into a mutable total. */
export function accumulateUsage(total, snapshot) {
	total.input += snapshot.input;
	total.cacheRead += snapshot.cacheRead;
	total.cacheWrite += snapshot.cacheWrite;
	total.output += snapshot.output;
	total.cost += snapshot.cost;
	return total;
}

/** Sum a list of snapshots into a new total. */
export function totalUsage(snapshots) {
	const total = zeroUsage();
	for (const snapshot of snapshots) accumulateUsage(total, snapshot);
	return total;
}

/**
 * Neutral one-line rendering, e.g. `Tokens: 12.3k in (85.0% cached) -> 1.2k out | $0.123 | +4.0k task tok`.
 * `extraTokens` is tokens-only usage from subagents that reported no breakdown.
 * Returns "" when there is nothing to show.
 */
export function usageLine(total, extraTokens = 0) {
	const extra = usageNumber(extraTokens);
	if (totalInput(total) + total.output + total.cost + extra <= 0) return "";
	const parts = [
		`Tokens: ${kFormat(totalInput(total))} in (${cacheRate(total).toFixed(1)}% cached) -> ${kFormat(total.output)} out`,
	];
	if (total.cost > 0) parts.push(`$${total.cost.toFixed(3)}`);
	if (extra > 0) parts.push(`+${kFormat(extra)} task tok`);
	return parts.join(" | ");
}

/** The usage payload of an assistant `message_end` event, or undefined. */
export function messageUsage(message) {
	if (!message || typeof message !== "object") return undefined;
	if (message.role !== "assistant") return undefined;
	return message.usage && typeof message.usage === "object" ? message.usage : undefined;
}

/**
 * Per-session usage ledger. Full usage (message_end / result usage) and
 * tokens-only progress (out-of-process subagents) are kept apart so an agent that
 * reports both is never counted twice.
 */
export function createUsageLedger() {
	const sessions = new WeakMap();
	const fallbackKey = {};

	function stateOf(key) {
		const k = key && typeof key === "object" ? key : fallbackKey;
		let state = sessions.get(k);
		if (!state) {
			state = { total: zeroUsage(), full: new Set(), progress: new Map() };
			sessions.set(k, state);
		}
		return state;
	}

	function addFull(key, agentId, usage) {
		const state = stateOf(key);
		accumulateUsage(state.total, usageSnapshot(usage));
		if (agentId) state.full.add(agentId);
	}

	return Object.freeze({
		/** Record one full usage payload. */
		recordUsage: addFull,
		/** Record a final result usage only when the agent never streamed message usage. */
		recordResultUsage(key, agentId, usage) {
			if (!usage || typeof usage !== "object") return false;
			const state = stateOf(key);
			if (agentId && state.full.has(agentId)) return false;
			addFull(key, agentId, usage);
			return true;
		},
		/** Record cumulative tokens-only progress for one subagent. */
		recordProgressTokens(key, agentId, tokens) {
			const n = usageNumber(tokens);
			if (!agentId || n <= 0) return;
			const state = stateOf(key);
			state.progress.set(agentId, Math.max(state.progress.get(agentId) ?? 0, n));
		},
		/** Snapshot: full totals plus tokens-only sum for agents with no full usage. */
		read(key) {
			const state = stateOf(key);
			let extraTokens = 0;
			for (const [id, tokens] of state.progress) {
				if (!state.full.has(id)) extraTokens += tokens;
			}
			return { total: { ...state.total }, extraTokens };
		},
	});
}

const SHARED_KEY = Symbol.for("herdchestra3.usage-ledger.v1");

/**
 * Process-wide ledger shared by the steward and in-process subagents (which
 * load their own extension instance). `key` is the steward sessionManager;
 * a new steward session starts a fresh ledger.
 */
export function sharedUsage() {
	let shared = globalThis[SHARED_KEY];
	if (!shared) {
		shared = { ledger: createUsageLedger(), key: null };
		Object.defineProperty(globalThis, SHARED_KEY, { value: shared, enumerable: false, configurable: true });
	}
	return shared;
}

/** Bind the ledger to a steward session; a different session gets a fresh ledger. */
export function bindUsageSession(sessionKey) {
	const shared = sharedUsage();
	if (sessionKey && shared.key !== sessionKey) {
		shared.ledger = createUsageLedger();
		shared.key = sessionKey;
	}
	return shared;
}
