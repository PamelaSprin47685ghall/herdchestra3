/**
 * Pure policy helpers for Herdchestra 3 host-omp activation wiring.
 * Zero I/O, zero ambient effects.
 */

import { createHash } from "node:crypto";

/** Marker prefix for internal Todo wake/delta prompts. */
export const TODO_MARKER_PREFIX = "[Todo ";
export const TODO_DELTA_PREFIX = "[Todo delta]\n";

const SLASH_OR_ESCAPE_RE = /^\s*(?:\/|!|\$|%|->|=>)/;
const BARE_EXIT_RE = /^(?:exit|quit)$/i;

export function isTodoInternalPrompt(text) {
	return typeof text === "string" && text.startsWith(TODO_MARKER_PREFIX);
}

/**
 * Whether raw submitted text should be intercepted as a user Fact (`F-xxx`).
 * Passes through empty strings, synthetic prompts, internal `[Todo ...]` frames,
 * slash commands (`/model`, `/herd`, `/kanban`), shell/python escapes (`!`, `$`, `%`),
 * queue prefixes (`->`, `=>`), and bare TUI `exit`/`quit`.
 */
export function shouldCaptureAsFact(text, options = null) {
	if (options?.synthetic === true) return false;
	if (typeof text !== "string") return false;
	const trimmed = text.trim();
	if (!trimmed) return false;
	if (isTodoInternalPrompt(text) || isTodoInternalPrompt(trimmed)) return false;
	if (SLASH_OR_ESCAPE_RE.test(text)) return false;
	if (BARE_EXIT_RE.test(trimmed)) return false;
	return true;
}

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

export function didTurnAbort(messages) {
	if (!Array.isArray(messages)) return false;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		if (msg.role === "assistant" && msg.stopReason === "aborted") return true;
		if (msg.role === "user") break;
	}
	return false;
}

export function formatBoardCommandOutput(station, formatStatusLine) {
	const snap = station.snapshot();
	const lines = [formatStatusLine(snap)];

	if (snap.globalPause || snap.enginePaused) {
		const state = snap.globalPause ? "STOPPED" : "SOFT-PAUSED";
		const reason = snap.pauseReason ? ` (${snap.pauseReason})` : "";
		lines.push(`State: ${state}${reason}`);
	}

	const fmtLimit = (value) => (Number.isFinite(value) ? `/${value}` : "");
	lines.push(
		`Turn Todos: ${snap.turnTodosCreated}${fmtLimit(snap.limits.maxTodos)} | ` +
			`Resurrections: ${snap.resurrectionsThisTurn}${fmtLimit(snap.limits.maxResurrections)} | ` +
			`maxConcurrent=${snap.limits.maxConcurrent === Infinity ? "unbounded" : snap.limits.maxConcurrent}`,
	);

	if (snap.facts.length > 0) {
		lines.push(`\nFACTS (${snap.facts.length}):`);
		for (const f of snap.facts) {
			const pct = Math.round((f.coverageRatio ?? 0) * 100);
			const oneLine = f.value.replace(/\s+/g, " ").trim().slice(0, 72);
			lines.push(`  - ${f.id} [${f.status} · ${pct}%] ${oneLine}`);
		}
	}

	if (snap.todos.length > 0) {
		lines.push(`\nTODOS (${snap.todos.length}):`);
		for (const t of snap.todos) {
			const tag =
				t.status === "done"
					? "done"
					: t.status === "blocked"
						? "blocked"
						: t.inWorkerId
							? `in ${t.inWorkerId}`
							: t.ready
								? "ready"
								: `wait:${t.depend.join(",")}`;
			const oneLine = t.value.replace(/\s+/g, " ").trim().slice(0, 72);
			lines.push(`  - ${t.id} [${tag}] ${oneLine}`);
		}
	}

	if (snap.assumptions.length > 0) {
		lines.push(`\nASSUMPTIONS (${snap.assumptions.length}):`);
		for (const a of snap.assumptions) {
			const oneLine = a.value.replace(/\s+/g, " ").trim().slice(0, 72);
			lines.push(`  - ${a.id} [${a.kind}${a.fromWorkerId ? ` ← ${a.fromWorkerId}` : ""}${a.ack ? " · ack" : " · open"}] ${oneLine}`);
		}
	}

	if (snap.workers.length > 0) {
		lines.push(`\nWORKERS (${snap.workers.length}):`);
		for (const w of snap.workers) {
			const usage = w.contextUsage?.percent == null ? "" : ` · context ${w.contextUsage.percent}%`;
			lines.push(`  - ${w.id} [${w.status}] todos=[${w.todos.join(", ")}]${w.model ? ` model=${w.model}` : ""}${usage}`);
		}
	}

	return lines.join("\n");
}

export function systemPromptSignature(systemPrompt) {
	if (!Array.isArray(systemPrompt)) return "";
	return createHash("sha256")
		.update(JSON.stringify(systemPrompt))
		.digest("hex")
		.slice(0, 16);
}

export function roleOf(ctx, registry) {
	const agentId = ctx?.agent?.id ?? ctx?.agentId ?? null;
	const binding = agentId ? registry.bindingOf(agentId) : null;
	if (binding) return binding;
	if (ctx?.agent?.kind && ctx.agent.kind !== "main") {
		return { role: "external", workerId: null, epoch: null };
	}
	return { role: "steward", workerId: null, epoch: null };
}

export function sessionKey(ctx) {
	return ctx?.sessionManager ?? ctx?.session ?? ctx?.agent ?? ctx?.agentId;
}

export function retryContext(event) {
	const prompt = event?.reason !== "revive" && typeof event?.prompt === "string" ? event.prompt : null;
	return prompt === null ? null : { prompt, systemPromptSig: systemPromptSignature(event?.systemPrompt) };
}

export function shouldRecordUserPrompt(event) {
	if (typeof event?.prompt !== "string" || event.prompt.trim() === "") return false;
	if (event.prompt.startsWith("[Todo Wake]") || event.prompt.startsWith("[Todo Nudge]")) return false;
	return true;
}

export function defaultModelEnv(env = {}) {
	const raw = env?.HERD_DEFAULT_MODEL;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed && trimmed.toLowerCase() !== "default" ? trimmed : null;
}

export function chineseEnv(env = {}) {
	const value = (key) => (env[key] == null ? "" : String(env[key]).trim().toLowerCase());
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
	return {
		customType: "todo-delta",
		content: [message?.content, reminder].filter(Boolean).join("\n\n"),
		display: false,
		attribution: "agent",
	};
}

export function stewardStartResponse(message, stewardSystemPrompt, systemPrompt) {
	const base = Array.isArray(systemPrompt) ? systemPrompt : [];
	return { ...(message ? { message } : {}), systemPrompt: [...base, stewardSystemPrompt] };
}

export function shouldObserveUsage(stopReason) {
	return stopReason !== "aborted" && stopReason !== "error";
}

export function softPauseMessage(enginePaused) {
	return enginePaused
		? "Todo whiteboard soft-paused: running Workers will finish, no new Workers dispatched."
		: "Todo whiteboard resumed.";
}

export function hardStopMessage(result) {
	const count = result.affectedWorkerIds?.length ?? result.affectedCardIds?.length ?? 0;
	return `Todo whiteboard hard-stopped (${count} running Worker(s) returned to queue). Run /kanban-resume to continue.`;
}

export function resumeMessage(result) {
	return `Todo whiteboard resumed (dispatched: ${result.dispatched.length}).`;
}

export function wakeCapability(pi) {
	return typeof pi?.sendUserMessage === "function"
		? { ok: true }
		: { ok: false, error: "Host does not support pi.sendUserMessage." };
}
