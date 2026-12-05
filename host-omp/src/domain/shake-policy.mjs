/**
 * Scoped tool-result shake planner and in-place message mutator for Steward
 * self-dispatched Worker slots (`W-xxx` where `self: true` / `model: "self"`).
 *
 * Pure synchronous domain — zero I/O, zero ambient effects.
 */

const ESTIMATE_VERSION_DESCRIPTION = "omp.messageEstimateVersion";

function bumpMessageEstimateVersion(message) {
	if (!message || typeof message !== "object") return;
	for (const sym of Object.getOwnPropertySymbols(message)) {
		if (sym.description === ESTIMATE_VERSION_DESCRIPTION) {
			const prev = typeof message[sym] === "number" ? message[sym] : 0;
			message[sym] = (prev + 1) | 0;
		}
	}
}

export function extractToolResultText(message) {
	if (!message || message.role !== "toolResult") return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	const parts = [];
	for (const block of message.content) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

export function estimateTokens(text) {
	const str = typeof text === "string" ? text : "";
	if (!str) return 0;
	return Math.max(1, Math.ceil(str.length / 4));
}

export function formatShakenToolResultNotice(worker, tokens) {
	const todos = Array.isArray(worker?.todos) && worker.todos.length > 0 ? `: ${worker.todos.join(", ")}` : "";
	const label = worker?.id ? `${worker.id}${todos} done` : "done";
	return `[shaken ~${tokens} tokens (${label})]`;
}

export function applyToolResultShake(message, replacement, now = 0) {
	if (!message || message.role !== "toolResult" || message.prunedAt !== undefined) return false;
	const originalText = extractToolResultText(message);
	if (!originalText || originalText.startsWith("[shaken ")) return false;

	if (Array.isArray(message.content)) {
		const nextContent = [];
		let replacedFirstText = false;
		for (const block of message.content) {
			if (block?.type !== "text") {
				nextContent.push(block);
			} else if (!replacedFirstText) {
				nextContent.push({ type: "text", text: replacement });
				replacedFirstText = true;
			}
		}
		if (!replacedFirstText) {
			nextContent.unshift({ type: "text", text: replacement });
		}
		message.content = nextContent;
	} else {
		message.content = [{ type: "text", text: replacement }];
	}
	message.prunedAt = now;
	bumpMessageEstimateVersion(message);
	return true;
}

function assistantHasToolCall(message, toolCallId) {
	if (!toolCallId || !message || message.role !== "assistant" || !Array.isArray(message.content)) {
		return false;
	}
	return message.content.some((block) => block?.type === "toolCall" && block.id === toolCallId);
}

function findDispatchStartIndex(messages, worker) {
	const dispatchId = typeof worker?.dispatchToolCallId === "string" && worker.dispatchToolCallId
		? worker.dispatchToolCallId
		: null;
	if (dispatchId) {
		for (let i = 0; i < messages.length; i += 1) {
			const msg = messages[i];
			if (msg?.role === "toolResult" && msg.toolCallId === dispatchId) {
				return i + 1;
			}
		}
		for (let i = 0; i < messages.length; i += 1) {
			if (assistantHasToolCall(messages[i], dispatchId)) {
				return i + 1;
			}
		}
	}

	if (typeof worker?.id === "string" && worker.id) {
		const marker = `worker: ${worker.id}`;
		for (let i = 0; i < messages.length; i += 1) {
			const msg = messages[i];
			if (msg?.role !== "toolResult") continue;
			if (msg.toolName && msg.toolName !== "todo_dispatch" && msg.toolName !== "todo_resurrect") continue;
			if (extractToolResultText(msg).includes(marker)) {
				return i + 1;
			}
		}
	}

	if (typeof worker?.startedAt === "number" && worker.startedAt > 0) {
		for (let i = 0; i < messages.length; i += 1) {
			const ts = messages[i]?.timestamp;
			if (typeof ts === "number" && ts >= worker.startedAt) {
				return i;
			}
		}
	}

	return -1;
}

function findDoneEndIndex(messages, doneToolCallId) {
	if (typeof doneToolCallId === "string" && doneToolCallId) {
		for (let i = 0; i < messages.length; i += 1) {
			const msg = messages[i];
			if (msg?.role === "toolResult" && msg.toolCallId === doneToolCallId) {
				return i;
			}
		}
	}
	return messages.length;
}

function extractMessagesFromEntries(entries) {
	if (!Array.isArray(entries)) return [];
	const out = [];
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		if (entry.type === "message" && entry.message && typeof entry.message === "object") {
			out.push(entry.message);
		} else if (typeof entry.role === "string") {
			out.push(entry);
		}
	}
	return out;
}

/**
 * Mutates toolResult messages in-place across both `agentMessages` and `branchEntries`
 * for the interval `(dispatchStart, doneEnd)` of each completed self-dispatched Worker.
 */
export function shakeMessagesForCompletedWorkers({
	completedWorkers = [],
	doneToolCallId = null,
	agentMessages = [],
	branchEntries = [],
	protectedToolCallIds = [],
	now = 0,
} = {}) {
	if (!Array.isArray(completedWorkers) || completedWorkers.length === 0) {
		return { shakenCount: 0, tokensFreed: 0, shakenToolCallIds: [] };
	}

	const protectedIds = new Set(Array.isArray(protectedToolCallIds) ? protectedToolCallIds.filter(Boolean) : []);
	if (doneToolCallId) protectedIds.add(doneToolCallId);
	for (const worker of completedWorkers) {
		if (worker?.dispatchToolCallId) protectedIds.add(worker.dispatchToolCallId);
	}

	const branchMessages = extractMessagesFromEntries(branchEntries);
	const liveMessages = Array.isArray(agentMessages) ? agentMessages : [];
	const collections = [liveMessages, branchMessages].filter((list) => list.length > 0);

	const replacementsByCallId = new Map();
	const mutatedObjects = new Set();
	let shakenCount = 0;
	let tokensFreed = 0;

	for (const worker of completedWorkers) {
		for (const messages of collections) {
			const startIdx = findDispatchStartIndex(messages, worker);
			if (startIdx < 0 || startIdx >= messages.length) continue;
			const endIdx = findDoneEndIndex(messages, doneToolCallId);
			for (let i = startIdx; i < endIdx && i < messages.length; i += 1) {
				const msg = messages[i];
				if (!msg || msg.role !== "toolResult") continue;
				const callId = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : null;
				if (callId && protectedIds.has(callId)) continue;
				if (mutatedObjects.has(msg)) continue;

				const originalText = extractToolResultText(msg);
				if (!originalText || originalText.startsWith("[shaken ") || msg.prunedAt !== undefined) continue;

				let plan = callId ? replacementsByCallId.get(callId) : null;
				if (!plan) {
					const origTokens = estimateTokens(originalText);
					const replacement = formatShakenToolResultNotice(worker, origTokens);
					const newTokens = estimateTokens(replacement);
					plan = {
						replacement,
						saved: Math.max(0, origTokens - newTokens),
						counted: false,
					};
					if (callId) replacementsByCallId.set(callId, plan);
				}

				if (applyToolResultShake(msg, plan.replacement, now)) {
					mutatedObjects.add(msg);
					if (!plan.counted) {
						plan.counted = true;
						shakenCount += 1;
						tokensFreed += plan.saved;
					}
				}
			}
		}
	}

	// Ensure any twin message object sharing a shaken toolCallId across agentMessages / branchEntries is also updated in-place.
	if (replacementsByCallId.size > 0) {
		for (const messages of collections) {
			for (const msg of messages) {
				if (!msg || msg.role !== "toolResult" || mutatedObjects.has(msg)) continue;
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : null;
				const plan = callId ? replacementsByCallId.get(callId) : null;
				if (!plan) continue;
				if (applyToolResultShake(msg, plan.replacement, now)) {
					mutatedObjects.add(msg);
				}
			}
		}
	}

	return {
		shakenCount,
		tokensFreed,
		shakenToolCallIds: [...replacementsByCallId.keys()],
	};
}
