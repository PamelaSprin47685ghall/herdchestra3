// Model / effort / mode / plan-review tickets. The rules for what a choice
// means live in `policy.mjs`; here we only read the live session and commit.

import {
	normalizeEffortLevels,
	reportExtras,
	resolveModel,
	resolvePlanChoice,
	THINKING_LEVELS,
} from "./policy.mjs";

function effortLevels(ctx) {
	try {
		return normalizeEffortLevels(ctx?.session?.getAvailableEffortSelectors?.());
	} catch {
		return undefined;
	}
}

export function createModelTickets({ adapter, pi, ctx, fail } = {}) {
	return {
		async setModelTicket({ provider, modelId } = {}) {
			try {
				if (typeof pi?.setModel !== "function") return { ok: false, code: "unsupported" };
				// pi.setModel takes a resolved Model, not a provider/id pair.
				const model = resolveModel({ provider, modelId }, ctx?.models);
				if (!model) return { ok: false, code: "unknown_model" };
				const switched = await pi.setModel(model);
				if (switched === false) return { ok: false, code: "model_rejected" };
				// ctx.model is a live getter in the extension context; the model query
				// fallback supports hosts exposing current() instead.
				const current = ctx?.model ?? ctx?.models?.current?.();
				return { ok: true, value: model, ...reportExtras(effortLevels(ctx), current ? { model: current } : {}) };
			} catch (error) {
				return fail("set-model", error);
			}
		},

		async setThinkingTicket({ level } = {}) {
			try {
				if (typeof pi?.setThinkingLevel !== "function") return { ok: false, code: "unsupported" };
				if (!THINKING_LEVELS.has(level)) return { ok: false, code: "invalid_level" };
				pi.setThinkingLevel(level);
				const current = pi?.getThinkingLevel?.();
				return { ok: true, ...reportExtras(effortLevels(ctx), current !== undefined ? { thinkingLevel: current } : {}) };
			} catch (error) {
				return fail("set-thinking", error);
			}
		},

		async setModeTicket(payload) {
			try {
				if (typeof ctx?.sessionModes?.set !== "function") return { ok: false, code: "unsupported" };
				const { clientId: _clientId, requestId: _requestId, ...request } = payload ?? {};
				const result = await ctx.sessionModes.set(request);
				if (result?.ok === false) return { ok: false, code: result.code ?? "mode_rejected", value: result };
				if (result?.ok !== true) return { ok: false, code: "mode_unconfirmed" };
				return { ok: true, value: result, ...(result.state ? { reported: { modes: result.state } } : {}) };
			} catch (error) {
				return fail("set-mode", error);
			}
		},

		async resolvePlanReviewTicket({ reviewId, choice, input } = {}) {
			try {
				if (typeof ctx?.resolvePlanReview !== "function") return { ok: false, code: "unsupported" };
				let pending;
				try {
					pending = ctx?.getPendingPlanReview?.();
				} catch {
					pending = undefined;
				}
				const choiceId = resolvePlanChoice(choice, pending);
				if (!choiceId) return { ok: false, code: "invalid_choice" };
				const resolved = ctx.resolvePlanReview(reviewId, choiceId, input);
				return resolved === false ? { ok: false, code: "not_resolved" } : { ok: true, value: resolved };
			} catch (error) {
				return fail("plan-review", error);
			}
		},

		async refreshSessionsTicket({ cwd } = {}) {
			try {
				return { ok: true, value: await adapter?.listProjectSessions?.(cwd) };
			} catch (error) {
				return fail("refresh-sessions", error);
			}
		},
	};
}
