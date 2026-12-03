/**
 * Pure policy helpers for Kanban activation wiring.
 *
 * Zero I/O, no host access, no service-to-service coupling.
 * Extracted from activation/index.mjs to keep the wiring clean and mechanical.
 */

import { createHash } from "node:crypto";

/** Marker prefix for Kanban wake prompts. */
const WAKE_MARKER = "[Kanban ";

/**
 * Whether this text is a Kanban-internal wake prompt (not a user prompt).
 * Wake prompts start with the reserved marker and are issued by internal
 * card-dispatch logic, not by the user.
 */
export function isKanbanWakePrompt(text) {
	return typeof text === "string" && text.startsWith(WAKE_MARKER);
}

/**
 * Whether the last turn's messages include a tool call to `ask` (the user was asked).
 * Scans backward from the end: stops at the first user role; records any `ask` seen.
 */
export function didTurnAskUser(messages) {
	if (!Array.isArray(messages)) return false;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		if (msg.role === "toolResult" && msg.toolName === "ask") return true;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block?.type === "toolCall" && block.name === "ask") return true;
			}
		}
		if (msg.role === "user") break;
	}
	return false;
}

/**
 * Format the Kanban board snapshot as a human-readable status display.
 * Renders columns, card counts, context usage, and system state.
 */
export function formatBoardCommandOutput(station, formatStatusLine) {
	const view = station.boardView({ includeArchived: true });
	const snap = station.snapshot();
	const lines = [formatStatusLine(snap)];

	// Pause state line
	if (snap.globalPause || snap.enginePaused) {
		const state = snap.globalPause ? "STOPPED" : "SOFT-PAUSED";
		const reason = snap.pauseReason ? ` (${snap.pauseReason})` : "";
		lines.push(`State: ${state}${reason}`);
	}

	// Budget line: cards/resurrections/limits
	lines.push(
		`Budget: ${snap.turnCardsEmitted}/${snap.limits.maxCards} cards | ` +
		`Resurrections: ${snap.resurrectionsThisTurn}/${snap.limits.maxResurrections} | ` +
		`maxConcurrent=${snap.limits.maxConcurrent}`,
	);

	// Column summaries
	for (const col of ["triage", "todo", "in-progress", "in-review", "done", "blocked", "yielded", "cancelled"]) {
		const entries = view.columns[col] ?? [];
		if (entries.length === 0) continue;

		lines.push(`\n${col.toUpperCase()} (${entries.length}):`);
		for (const item of entries) {
			const extra = col === "triage"
				? `[${item.kind}${item.fromCardId ? ` from ${item.fromCardId}` : ""}]`
				: `[gen=${item.gen} rev=${item.revisions}]`;
			const usage = item.contextUsage?.percent == null ? "" : ` · context ${item.contextUsage.percent}%`;
			lines.push(`  - ${item.id} ${extra} ${item.title}${usage}`);
		}
	}

	return lines.join("\n");
}

/**
 * Compute a stable 16-hex signature of a systemPrompt array.
 * Used to detect policy changes across a turn retry (e.g., thinking level change).
 */
export function systemPromptSignature(systemPrompt) {
	if (!Array.isArray(systemPrompt)) return "";
	return createHash("sha256")
		.update(JSON.stringify(systemPrompt))
		.digest("hex")
		.slice(0, 16);
}

/**
 * Decision: who is the agent in this context, and what role do they play?
 * Returns one of: { role: "steward", ... }, { role: "devops", cardId, epoch, ... },
 * { role: "qa", ... }, or { role: "external", ... }.
 *
 * This pure function reads the context and binding cache; it makes no decisions
 * about routing or capability injection.
 */
export function roleOf(ctx, registry) {
	const agentId = ctx?.agent?.id ?? ctx?.agentId ?? null;
	const binding = agentId ? registry.bindingOf(agentId) : null;
	if (binding) {
		return binding;
	}
	if (ctx?.agent?.kind && ctx.agent.kind !== "main") {
		return { role: "external", cardId: null, epoch: null, onTerminal: null };
	}
	return { role: "steward", cardId: null, epoch: null, onTerminal: null };
}

/** Session identity key used by activation and registry. */
export function sessionKey(ctx) {
	return ctx?.sessionManager ?? ctx?.session ?? ctx?.agent ?? ctx?.agentId;
}

/** Retry context must belong to a real user prompt, never a revival. */
export function retryContext(event) {
	const prompt = event?.reason !== "revive" && typeof event?.prompt === "string" ? event.prompt : null;
	return prompt === null ? null : { prompt, systemPromptSig: systemPromptSignature(event?.systemPrompt) };
}

/** A nonempty user prompt, excluding internal Kanban wakes, starts steward usage. */
export function shouldRecordUserPrompt(event) {
	return typeof event?.prompt === "string" && event.prompt.trim() !== "" && !isKanbanWakePrompt(event.prompt);
}

/** Prompt used by a non-steward start hook is suppressed only while resuming. */
export function resumedMessage(identity, message) {
	return !identity.resuming && message ? { message } : undefined;
}

export function defaultModelEnv(env = {}) {
	const raw = env?.HERD_DEFAULT_MODEL;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed && trimmed.toLowerCase() !== "default" ? trimmed : null;
}

export function chineseEnv(env = {}) {
	const value = (key) => env[key] == null ? "" : String(env[key]).trim().toLowerCase();
	const direct = value("HERD_CHINESE");
	if (direct) {
		if (direct !== "on" && direct !== "off") throw new Error(`Invalid state "${direct}" for chinese. Available: off, on`);
		return direct === "on";
	}
	if (["1", "true"].includes(value("HERD_DISABLE_CHINESE"))) return false;
	const legacy = value("HERD_CHINESE_REMINDER");
	if (legacy) {
		if (legacy !== "on" && legacy !== "off") throw new Error(`Invalid state "${legacy}" for chinese. Available: off, on`);
		return legacy === "on";
	}
	return ["1", "true"].includes(value("HERD_DISABLE_CHINESE_REMINDER")) ? false : null;
}

export function addChineseReminder(message, reminder) {
	if (!reminder) return message;
	return { customType: "kanban-delta", content: [message?.content, reminder].filter(Boolean).join("\n\n"), display: false, attribution: "agent" };
}

/** Steward start response preserves host prompt blocks and appends the canon. */
export function stewardStartResponse(message, stewardSystemPrompt, systemPrompt) {
	const base = Array.isArray(systemPrompt) ? systemPrompt : [];
	return { ...(message ? { message } : {}), systemPrompt: [...base, stewardSystemPrompt] };
}

/** Terminal/aborted provider messages do not update the per-agent host observer. */
export function shouldObserveUsage(stopReason) {
	return stopReason !== "aborted" && stopReason !== "error";
}

/** Subscriber identity recorded for full provider usage. */
export function usageSubscriberId(identity, ctx) {
	return identity.subscriberId ?? ctx?.agent?.id ?? ctx?.agentId ?? null;
}

const CORRUPT_BOARD_CODES = new Set(["INVALID_JSON", "INVALID_BOARD", "UNSUPPORTED_VERSION"]);

/** Corrupt bytes must be quarantined before the first persist overwrites them. */
export function shouldQuarantineRestore(result) {
	return Boolean(result && result.ok === false && CORRUPT_BOARD_CODES.has(result.code));
}

/** Restore happens once per steward lifecycle, before publishing the peer board. */
export function shouldRestoreBoard(restored) {
	return !restored;
}

export function softPauseMessage(enginePaused) {
	return enginePaused
		? "Kanban soft-paused: running cards will finish, no new cards dispatched."
		: "Kanban resumed.";
}

export function hardStopMessage(result) {
	return `Kanban hard-stopped (${result.affectedCardIds.length} in-flight card(s) returned to todo). Run /kanban-resume to continue.`;
}

export function resumeMessage(result) {
	return `Kanban resumed (dispatched: ${result.dispatched.length}).`;
}

/** Native Kanban tool adapter: a terminal successful result closes the worker. */
export function isTerminalResult(result) {
	return Boolean(result && !result.isError && result.details?.stopLoop === true);
}

/** Steward wake capability: unavailable sendUserMessage fails closed. */
export function wakeCapability(pi) {
	return typeof pi?.sendUserMessage === "function"
		? { ok: true }
		: { ok: false, error: "Host does not support pi.sendUserMessage." };
}

