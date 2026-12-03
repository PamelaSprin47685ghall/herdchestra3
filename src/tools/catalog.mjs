// Native Kanban actions. Board and card documents use the kanban:// protocol.

import { emittedDetails, formatResult, requireRole, resolveIdentity, terminalDetails, toolText } from "../station/domain/tool-policy.mjs";

export function createToolCatalog({ station, host, submitVerdict }) {
	const triageApply = {
		name: "kanban_triage_apply",
		label: "Kanban Triage Apply",
		loadMode: "essential",
		description:
			"Steward dispatch & flatMap(Triage* -> Todo*): emit 0..N vertical todo cards directly from the user's message (omit consume or pass []), or atomically consume DevOps/QA triage IDs (use emit: [] to acknowledge or dismiss). Pass model selection out-of-band via each card's structured `model` / `qaModel` fields (same metadata tier as `note`), never in mission, guards, checks, or note.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["emit"],
			properties: {
				consume: {
					type: "array",
					items: { type: "string" },
					description: "Optional triage item IDs to consume atomically (e.g. ['T-001']). Omit or pass [] when dispatching directly from the user's message.",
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
							estimatedMinutes: { anyOf: [{ type: "number", exclusiveMinimum: 0 }, { type: "string", pattern: "^\\d+(?:\\.\\d+)?m$" }], description: "Optional soft time estimate in minutes, e.g. 10 or 10m." },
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
								description: "Whether to send to independent clean-eyes QA (default true).",
							},
							model: {
								type: "string",
								description: "Optional out-of-band model metadata for DevOps (same metadata tier as note; absent resolves to the documented global default at spawn). Never write model selection into mission, guards, checks, or note.",
							},
							qaModel: {
								type: "string",
								description: "Optional out-of-band model metadata for QA (same metadata tier as note; absent resolves to the documented global default at spawn). Never write model selection into mission, guards, checks, or note.",
							},
						},
					},
				},
				note: {
					type: "string",
					description: "Optional dispatch-level rationale for the board/human reader (out-of-band metadata; not injected into worker prompts and never used to carry model selection).",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["steward"], "kanban_triage_apply");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeTriageApply(params);
			return formatResult(res, toolText.triage, emittedDetails);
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
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["steward"], "kanban_cancel");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeCancel(params);
			return formatResult(res, toolText.cancel);
		},
	};

	const resurrect = {
		name: "kanban_resurrect",
		label: "Kanban Resurrect",
		loadMode: "essential",
		description: "Steward: return any card to todo, resuming its DevOps session when compatible.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["id", "reason"],
			properties: {
				id: { type: "string", description: "Card ID (e.g. 'K-001')." },
				reason: { type: "string", description: "Why the card should be resumed." },
				instructions: { type: "string", description: "Optional DevOps follow-up instructions." },
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const denied = requireRole(resolveIdentity(host.session.roleOf(ctx)), ["steward"], "kanban_resurrect");
			if (denied) return formatResult(denied, () => "");
			return formatResult(station.executeResurrect(params), toolText.resurrect);
		},
	};

	const propose = {
		name: "kanban_propose",
		label: "Kanban Propose",
		loadMode: "essential",
		description:
			"DevOps/QA -> Steward fire-and-forget `side` expression/signal channel — NOT work dispatch; Steward alone decides whether to dispatch cards, revise `kanban://K-xxx`, or acknowledge/dismiss (`emit: []`). First-class uses: (1) voice counter-intuitive core findings, surprising invariants, hidden constraints, risks, blockers, or contract-revision needs anytime — even on Mainline topics (anti-pitfall rules never chill honest core discoveries); and (2) surface genuinely orthogonal, ready-now parallel-work leads (MUST be runnable right now against current repo state, zero dependency on unfinished Mainline output, no racing on in-flight files) to multiply board throughput. No `side` quota: emit nothing when cohesive with neither discoveries nor ready-now parallel leads. NEVER use `side` to abdicate own Mainline steps, deliverables, edge cases, tough subproblems, or trivial 1–2 line inline edits, and NEVER propose premature acceptance checks, parity audits, QA/review/verification passes, or downstream work ahead of landed prerequisites (built-in post-DevOps QA owns acceptance). Steward triages and dismisses anti-pattern proposals.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["items"],
			properties: {
				items: {
					type: "array",
					minItems: 1,
					description: "One or more `side` expressions to send to Steward without waiting (Steward decides whether to dispatch, revise, or acknowledge): counter-intuitive core findings, discoveries, blockers, or card-revision signals (welcome anytime, even on Mainline topics); or genuinely orthogonal, ready-now parallel-work leads (zero dependency on unfinished output, no file races — never Mainline abdication or premature acceptance/audit/QA tasks).",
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
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["devops", "qa"], "kanban_propose");
			if (denied) return formatResult(denied, () => "");
			const res = station.executePropose(identity.cardId, identity.epoch, params);
			return formatResult(res, toolText.propose, ({ triageIds }) => ({ triageIds }));
		},
	};

	const verdict = {
		name: "kanban_verdict",
		label: "Kanban Verdict",
		loadMode: "essential",
		description:
			"QA departure: write qa/SKILL.md with evidence first, then choose APPROVE, REVISE, or BLOCK.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["decision"],
			properties: {
				decision: {
					type: "string",
					enum: ["APPROVE", "REVISE", "BLOCK"],
					description: "Verification decision after exercising AI manual checks.",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["qa"], "kanban_verdict");
			if (denied) return formatResult(denied, () => "");
			return submitVerdict(identity.cardId, identity.epoch, params?.decision)
				.then((res) => formatResult(res, toolText.verdict, terminalDetails));
		},
	};

	return Object.freeze([triageApply, cancel, resurrect, propose, verdict]);
}
