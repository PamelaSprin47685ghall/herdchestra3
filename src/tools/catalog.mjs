// Native `kanban_*` tool catalog (7 tools, strict role partitioning).
//
// Role breakdown:
//   - Steward : kanban_triage_apply, kanban_cancel, kanban_board, kanban_card
//   - Worker  : kanban_propose, kanban_finish, kanban_board, kanban_card
//   - Verifier: kanban_verdict, kanban_propose, kanban_board, kanban_card

import { failure } from "../station/domain/primitives.mjs";

export const STEWARD_KANBAN_TOOLS = Object.freeze([
	"kanban_triage_apply",
	"kanban_cancel",
	"kanban_board",
	"kanban_card",
]);

export const WORKER_KANBAN_TOOLS = Object.freeze([
	"kanban_propose",
	"kanban_finish",
	"kanban_board",
	"kanban_card",
]);

export const VERIFIER_KANBAN_TOOLS = Object.freeze([
	"kanban_verdict",
	"kanban_propose",
	"kanban_board",
	"kanban_card",
]);

export const ALL_KANBAN_TOOLS = Object.freeze([
	"kanban_triage_apply",
	"kanban_cancel",
	"kanban_propose",
	"kanban_finish",
	"kanban_verdict",
	"kanban_board",
	"kanban_card",
]);

function formatResult(result, renderText) {
	if (!result?.ok) {
		const code = result?.code ?? "ERROR";
		const message = result?.message ?? "Operation failed.";
		return {
			content: [{ type: "text", text: `Error [${code}]: ${message}` }],
			isError: true,
			details: result,
		};
	}
	return {
		content: [{ type: "text", text: renderText(result) }],
		details: result,
	};
}

function resolveIdentity(host, ctx) {
	const raw = host.session.roleOf(ctx);
	if (!raw || typeof raw !== "object") {
		return { role: "steward", cardId: null, epoch: null };
	}
	return {
		role: raw.role ?? "steward",
		cardId: raw.cardId ?? null,
		epoch: typeof raw.epoch === "number" ? raw.epoch : null,
	};
}

function requireRole(identity, allowed, toolName) {
	if (!allowed.includes(identity.role)) {
		return failure(
			"ROLE_FORBIDDEN",
			`Tool "${toolName}" is restricted to [${allowed.join(", ")}]; current role is "${identity.role}".`,
		);
	}
	return null;
}

export function createToolCatalog({ station, host }) {
	const triageApply = {
		name: "kanban_triage_apply",
		label: "Kanban Triage Apply",
		loadMode: "essential",
		description:
			"Steward flatMap(Triage+ -> Todo*): atomically consume one or more triage IDs and emit 0..N vertical todo cards (use emit: [] to acknowledge or dismiss).",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["consume", "emit"],
			properties: {
				consume: {
					type: "array",
					minItems: 1,
					items: { type: "string" },
					description: "Triage item IDs to consume atomically (e.g. ['T-001']).",
				},
				emit: {
					type: "array",
					description: "0..N new vertical todo cards to emit. Pass [] to acknowledge or dismiss.",
					items: {
						type: "object",
						additionalProperties: false,
						required: ["title", "mission", "guards", "checks"],
						properties: {
							title: { type: "string", description: "Short card title." },
							mission: {
								type: "string",
								description: "Clear WHAT to achieve, preserving verbatim user constraints and contracts.",
							},
							guards: {
								type: "array",
								minItems: 1,
								items: { type: "string" },
								description: "Guarded-command outcomes defining when to finish directly, propose side-triage, or yield.",
							},
							checks: {
								type: "array",
								minItems: 1,
								items: { type: "string" },
								description: "Concrete AI manual verification scenarios and edge cases to exercise.",
							},
							scope: {
								type: "array",
								items: { type: "string" },
								description: "Optional suggested file/directory paths for concurrency awareness.",
							},
							review: {
								type: "boolean",
								description: "Whether to send to independent clean-eyes Verifier (default true).",
							},
							model: {
								type: "string",
								description: "Optional model override for the Worker.",
							},
							verifierModel: {
								type: "string",
								description: "Optional model override for the Verifier.",
							},
						},
					},
				},
				note: {
					type: "string",
					description: "Optional rationale for consuming/dismissing/emitting.",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host, ctx);
			const denied = requireRole(identity, ["steward"], "kanban_triage_apply");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeTriageApply(params);
			return formatResult(res, (out) => {
				const emitted = out.emitted.length > 0
					? out.emitted.map((c) => `${c.id} (${c.title})`).join(", ")
					: "none (acknowledged/dismissed)";
				const dispatched = out.dispatched.length > 0 ? ` | dispatched: ${out.dispatched.join(", ")}` : "";
				return `Consumed [${out.consumed.join(", ")}] -> emitted: ${emitted}${dispatched}.`;
			});
		},
	};

	const cancel = {
		name: "kanban_cancel",
		label: "Kanban Cancel",
		loadMode: "essential",
		description: "Steward: cancel a non-terminal card and immediately abort it if running.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["id"],
			properties: {
				id: { type: "string", description: "Card ID to cancel (e.g. 'K-001')." },
				reason: { type: "string", description: "Optional cancellation reason." },
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host, ctx);
			const denied = requireRole(identity, ["steward"], "kanban_cancel");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeCancel(params);
			return formatResult(res, (out) => `Cancelled ${out.card.id} (${out.card.title}).`);
		},
	};

	const propose = {
		name: "kanban_propose",
		label: "Kanban Propose",
		loadMode: "essential",
		description:
			"Worker/Verifier CPS side-triage: submit 1..N side discoveries or follow-up proposals into Steward triage without blocking.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["items"],
			properties: {
				items: {
					type: "array",
					minItems: 1,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["title", "body"],
						properties: {
							title: { type: "string", description: "Concise proposal title." },
							body: { type: "string", description: "Concrete facts, evidence, file coordinates, and suggested checks." },
							scope: {
								type: "array",
								items: { type: "string" },
								description: "Optional affected files or directories.",
							},
						},
					},
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host, ctx);
			const denied = requireRole(identity, ["worker", "verifier"], "kanban_propose");
			if (denied) return formatResult(denied, () => "");
			const res = station.executePropose(identity.cardId, identity.epoch, params);
			return formatResult(res, (out) => `Queued side-triage: ${out.triageIds.join(", ")}. Continue your card.`);
		},
	};

	const finish = {
		name: "kanban_finish",
		label: "Kanban Finish",
		loadMode: "essential",
		description:
			"Worker terminal tool: finish your card (`done` -> in-review or done; `yield` -> blocked on Steward) and stop this task.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["status", "report"],
			properties: {
				status: {
					type: "string",
					enum: ["done", "yield"],
					description: "'done' when mission + manual checks are complete; 'yield' when blocked by a prerequisite or contradiction.",
				},
				report: {
					type: "string",
					description: "Summary of changes and manual-check evidence (for done) or blocker findings (for yield).",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host, ctx);
			const denied = requireRole(identity, ["worker"], "kanban_finish");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeFinish(identity.cardId, identity.epoch, params);
			return formatResult(res, (out) => {
				const triageNote = out.triageItem ? ` (emitted ${out.triageItem.id})` : "";
				return `Card ${out.card.id} moved to ${out.card.column}${triageNote}. Ending task.`;
			});
		},
	};

	const verdict = {
		name: "kanban_verdict",
		label: "Kanban Verdict",
		loadMode: "essential",
		description:
			"Verifier terminal tool: conclude independent review with APPROVE, REVISE (with exact repro), or ESCALATE, and stop this task.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["decision", "report"],
			properties: {
				decision: {
					type: "string",
					enum: ["APPROVE", "REVISE", "ESCALATE"],
					description: "Verification decision after exercising AI manual checks.",
				},
				report: {
					type: "string",
					description: "Observed verification evidence, or exact failing repro commands and expected vs actual output.",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host, ctx);
			const denied = requireRole(identity, ["verifier"], "kanban_verdict");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeVerdict(identity.cardId, identity.epoch, params);
			return formatResult(res, (out) => {
				const triageNote = out.triageItem ? ` (emitted ${out.triageItem.id})` : "";
				return `Verdict ${params.decision} recorded for ${out.card.id} -> ${out.card.column}${triageNote}. Ending review.`;
			});
		},
	};

	const board = {
		name: "kanban_board",
		label: "Kanban Board",
		loadMode: "essential",
		description: "Read-only summary of all Kanban columns, active cards, limits, and pause state.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				includeArchived: {
					type: "boolean",
					description: "Include yielded, blocked, and cancelled columns (default false).",
				},
			},
		},
		execute(_toolCallId, params) {
			const res = station.boardView({ includeArchived: Boolean(params?.includeArchived) });
			return formatResult(res, (out) => JSON.stringify(out, null, 2));
		},
	};

	const card = {
		name: "kanban_card",
		label: "Kanban Card",
		loadMode: "essential",
		description: "Read-only full detail of a single card (K-xxx) or triage item (T-xxx).",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["id"],
			properties: {
				id: { type: "string", description: "Card ID (K-xxx) or triage ID (T-xxx)." },
			},
		},
		execute(_toolCallId, params) {
			const res = station.cardView(params?.id);
			return formatResult(res, (out) => JSON.stringify(out, null, 2));
		},
	};

	return Object.freeze([triageApply, cancel, propose, finish, verdict, board, card]);
}
