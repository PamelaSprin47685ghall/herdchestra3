// Mechanical event forwarding. Each handler is isolated: omp extensions have no
// isolation, so a throw here would tear down the whole session.
//
// This file only reads the host and forwards. What a payload *means* (the meta
// patch it produces) lives in `policy.mjs`, which touches no host object.

import {
	modelFromEvent,
	modelMetaPatch,
	normalizeThinkingLevels,
	thinkingMetaPatch,
} from "./policy.mjs";

// The host's own readings, taken here because they are I/O on a live session.
function readThinkingLevels(ctx) {
	try {
		return normalizeThinkingLevels(
			ctx?.session?.getAvailableEffortSelectors?.(),
			ctx?.models?.current?.(),
		);
	} catch {
		return undefined;
	}
}

const event = (station, method, payload) => station[method]?.(payload);

const EVENT_MAP = {
	agent_start: (payload, _ctx, station) => event(station, "onAgentEvent", payload),
	turn_end: () => undefined,
	agent_end: (payload, _ctx, station) => event(station, "onAgentEvent", payload),
	message_start: (payload, _ctx, station) => event(station, "onAgentEvent", payload),
	message_update: (payload, _ctx, station) => event(station, "onAgentEvent", payload),
	message_end: (payload, _ctx, station) => event(station, "onAgentEvent", payload),
	tool_execution_start: (payload, _ctx, station) => event(station, "onAgentEvent", payload),
	tool_execution_update: (payload, _ctx, station) => event(station, "onAgentEvent", payload),
	tool_execution_end: (payload, _ctx, station) => event(station, "onAgentEvent", payload),
	queue_update: (payload, _ctx, station) => event(station, "onQueueUpdate", payload),
	todo_reminder: (payload, _ctx, station) => event(station, "onTodoUpdate", payload?.todos ?? payload),
	todo_auto_clear: (_payload, _ctx, station) => event(station, "onTodoUpdate", []),
	model_change: (payload, ctx, station) =>
		event(station, "onMetaUpdate", modelMetaPatch(modelFromEvent(payload), readThinkingLevels(ctx))),
	model_changed: (payload, ctx, station) =>
		event(station, "onMetaUpdate", modelMetaPatch(modelFromEvent(payload), readThinkingLevels(ctx))),
	model_select: (payload, ctx, station) =>
		event(station, "onMetaUpdate", modelMetaPatch(modelFromEvent(payload), readThinkingLevels(ctx))),
	thinking_level_change: (payload, ctx, station) =>
		event(station, "onMetaUpdate", thinkingMetaPatch(payload, readThinkingLevels(ctx))),
	thinking_level_changed: (payload, ctx, station) =>
		event(station, "onMetaUpdate", thinkingMetaPatch(payload, readThinkingLevels(ctx))),
	mode_changed: (payload, _ctx, station) => event(station, "onMetaUpdate", { modes: payload?.state ?? payload }),
	notice: (payload, _ctx, station) => station.onNotify?.(payload?.message ?? payload, payload?.level ?? "info"),
	plan_review_requested: (payload, _ctx, station) => event(station, "onPlanReviewRequested", payload),
	plan_review_resolved: (payload, _ctx, station) => event(station, "onPlanReviewResolved", payload),
	session_switch: (payload, ctx, station) => station.onSessionSwitch?.(ctx, payload),
	session_clear: (payload, ctx, station) => station.onSessionClear?.(ctx, payload),
	session_branch: (payload, ctx, station) => station.onSessionBranch?.(ctx, payload),
};

// Switching or branching a session changes what the browser should see.
const SESSION_CHANGED = new Set(["session_switch", "session_branch", "session_clear"]);

export function wireHooks({
	pi,
	getStation,
	diagnostics,
	onSessionStart,
	onSessionShutdown,
	onSessionChange,
	onUsageChange,
} = {}) {
	const guard = (name, handler) => async (...args) => {
		try {
			return await handler(...args);
		} catch (error) {
			diagnostics?.record?.(`hook:${name}`, error);
			return undefined;
		}
	};

	pi.on("session_start", guard("session_start", onSessionStart));
	pi.on("session_shutdown", guard("session_shutdown", onSessionShutdown));

	for (const [name, forward] of Object.entries(EVENT_MAP)) {
		pi.on(
			name,
			guard(name, (payload, ctx) => {
				const station = getStation?.();
				if (!station) return undefined;
				const result = forward(payload, ctx, station);
				if (name === "message_end" || name === "turn_end" || name === "agent_end") onUsageChange?.(ctx);
				if (SESSION_CHANGED.has(name)) onSessionChange?.(ctx);
				return result;
			}),
		);
	}
}
