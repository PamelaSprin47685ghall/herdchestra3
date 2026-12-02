// Native Kanban actions. Board and card documents use the kanban:// protocol.

import { failure } from "../station/domain/primitives.mjs";

function formatResult(result, renderText, details) {
	if (!result?.ok) {
		const code = result?.code ?? "ERROR";
		const message = result?.message ?? "Operation failed.";
		return {
			content: [{ type: "text", text: `Error [${code}]: ${message}` }],
			isError: true,
			details: { code },
		};
	}
	return {
		content: [{ type: "text", text: renderText(result) }],
		details: details?.(result),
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
			"Steward dispatch & flatMap(Triage* -> Todo*): emit 0..N vertical todo cards directly from the user's message (omit consume or pass []), or atomically consume DevOps/QA triage IDs (use emit: [] to acknowledge or dismiss).",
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
								description: "Optional model override for the DevOps.",
							},
							qaModel: {
								type: "string",
								description: "Optional model override for the QA.",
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
				const emittedIds = out.emitted.map((c) => c.id).join(",");
				const head = out.emitted.length
					? (out.consumed.length ? `${out.consumed.join(",")}→${emittedIds}` : `emit:${emittedIds}`)
					: `ack:${out.consumed.join(",")}`;
				return `${head}${out.dispatched.length ? `; run:${out.dispatched.join(",")}` : ""}`;
			}, (out) => ({ emitted: out.emitted.map(({ id }) => ({ id })) }));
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
			return formatResult(res, (out) => `${out.card.id}→cancelled`);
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
			const denied = requireRole(resolveIdentity(host, ctx), ["steward"], "kanban_resurrect");
			if (denied) return formatResult(denied, () => "");
			return formatResult(station.executeResurrect(params), (out) => `${out.card.id}→todo${out.unchanged ? "" : `(resurrect#${out.card.resurrectCount})`}${out.dispatched.length ? `; run:${out.dispatched.join(",")}` : ""}`);
		},
	};

	const propose = {
		name: "kanban_propose",
		label: "Kanban Propose",
		loadMode: "essential",
		description:
			"DevOps/QA to Steward side channel: send discoveries, blockers, or requests to revise mission, guards, checks, or scope. Steward decides by editing kanban://K-xxx.",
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
			const denied = requireRole(identity, ["devops", "qa"], "kanban_propose");
			if (denied) return formatResult(denied, () => "");
			const res = station.executePropose(identity.cardId, identity.epoch, params);
			return formatResult(res, (out) => `side:${out.triageIds.join(",")}`);
		},
	};

	const finish = {
		name: "kanban_finish",
		label: "Kanban Finish",
		loadMode: "essential",
		description:
			"DevOps terminal tool: finish your card (`done` -> in-review or done; `yield` -> blocked on Steward) and stop this task.",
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
			const denied = requireRole(identity, ["devops"], "kanban_finish");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeFinish(identity.cardId, identity.epoch, params);
			return formatResult(res, (out) => `${out.card.id}→${out.card.column}${out.triageItem ? `; side:${out.triageItem.id}` : ""}`, (out) => ({ stopLoop: out.stopLoop }));
		},
	};

	const verdict = {
		name: "kanban_verdict",
		label: "Kanban Verdict",
		loadMode: "essential",
		description:
			"QA terminal tool: conclude independent review with APPROVE, REVISE (with exact repro), or ESCALATE, and stop this task.",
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
			const denied = requireRole(identity, ["qa"], "kanban_verdict");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeVerdict(identity.cardId, identity.epoch, params);
			return formatResult(res, (out) => `${out.card.id}→${out.card.column}(r${out.card.revisions})${out.triageItem ? `; side:${out.triageItem.id}` : ""}`, (out) => ({ stopLoop: out.stopLoop }));
		},
	};

	return Object.freeze([triageApply, cancel, resurrect, propose, finish, verdict]);
}
