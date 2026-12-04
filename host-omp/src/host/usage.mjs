// Provider usage normalization, native display, and root-session journal.
const BOLD_DIGITS = [..."𝟬𝟭𝟮𝟯𝟰𝟱𝟲𝟳𝟴𝟵"];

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

export function usageLine(current, total) {
	const bold = (value) => value.replace(/[0-9]/g, (digit) => BOLD_DIGITS[Number(digit)]);
	const format = (value) => `${kFormat(totalInput(value))} × ${cacheRate(value).toFixed(1)}% → ${kFormat(value.output)} [¥${bold(value.cost.toFixed(3))}]`;
	return `Δ: ${format(current)}; Σ: ${format(total)};`;
}

/** The usage payload of an assistant `message_end` event, or undefined. */
export function messageUsage(message) {
	if (!message || typeof message !== "object") return undefined;
	if (message.role !== "assistant") return undefined;
	return message.usage && typeof message.usage === "object" ? message.usage : undefined;
}

export function readBranchUsage(manager) {
	const total = zeroUsage();
	let last = zeroUsage();
	for (const entry of manager?.getBranchView?.() ?? manager?.getBranch?.() ?? []) {
		const usage = entry.type === "model_usage" ? entry.usage : entry.type === "message" ? messageUsage(entry.message) : null;
		if (!usage) continue;
		last = usageSnapshot(usage);
		accumulateUsage(total, last);
	}
	return { total, last };
}

// A fresh monitor backs every OMP native invocation. Resume and goal nudges
// deliver their own delta, not the previously persisted child transcript.
export async function persistTaskUsage({ manager, sessionId, file }, agentId, usage) {
	if (!manager?.appendModelUsage) return false;
	let target = manager;
	if (manager.getSessionId() !== sessionId) {
		if (!file) return false;
		target = await manager.constructor.open(file, undefined, undefined, { throwIfMissing: true, suppressBreadcrumb: true });
	}
	try {
		const owner = { sessionId, parentId: target.getLeafId() };
		const snapshot = usageSnapshot(usage);
		const payload = {
			kind: "subagent",
			agentId,
			usage: { ...usage, ...snapshot, totalTokens: usage.totalTokens ?? totalInput(snapshot) + snapshot.output,
				cost: { ...(typeof usage.cost === "object" ? usage.cost : {}), total: snapshot.cost } },
		};
		if (!target.appendModelUsage(payload, owner)) return false;
		target.flushSync?.();
		return true;
	} finally {
		if (target !== manager) await target.close();
	}
}
