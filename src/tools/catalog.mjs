// Herdchestra 3 zero-paraphrase coordination tools.
//
// Every inter-agent reference travels strictly as an ID array (`todos`),
// rendered at the receiver as its topological transitive closure ("for 闭包").
// Free-text mission/instruction fields do not exist on dispatch/resurrect.

import { formatResult, requireRole, resolveIdentity, toolText } from "../station/domain/tool-policy.mjs";

export function createToolCatalog({ station, host }) {
	const dispatch = {
		name: "todo_dispatch",
		label: "Todo Dispatch",
		loadMode: "essential",
		description:
			"Steward: dispatch 1..N ready Todo IDs (e.g. ['T-001', 'T-002']) into a new Worker slot (W-xxx). Zero free-text instructions allowed — the Worker receives the full YAML transitive closure of `todos`. Pass `model` explicitly per model policy.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["todos"],
			properties: {
				todos: {
					type: "array",
					minItems: 1,
					items: { type: "string" },
					description: "Array of entity IDs (must include >= 1 ready T-xxx) whose transitive closure is delivered to the Worker.",
				},
				model: {
					type: "string",
					description: "Out-of-band model selector (e.g. provider/model:effort).",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["steward"], "todo_dispatch");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeDispatch(params);
			return formatResult(res, toolText.dispatch, (out) => ({
				workerId: out.worker.id,
				dispatched: out.dispatched,
			}));
		},
	};

	const resurrect = {
		name: "todo_resurrect",
		label: "Todo Resurrect",
		loadMode: "essential",
		description:
			"Steward: resume a Worker slot (W-xxx) with an updated `todos` ID array, reusing its warm session prefix and delivering only the incremental closure delta. Zero free-text instructions allowed.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["id", "todos"],
			properties: {
				id: {
					type: "string",
					description: "Worker slot ID to resume (e.g. 'W-001').",
				},
				todos: {
					type: "array",
					minItems: 1,
					items: { type: "string" },
					description: "Updated array of entity IDs (must include >= 1 T-xxx) whose closure delta is delivered.",
				},
				model: {
					type: "string",
					description: "Optional out-of-band model override.",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["steward"], "todo_resurrect");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeResurrect(params);
			return formatResult(res, toolText.resurrect, (out) => ({
				workerId: out.worker.id,
				dispatched: out.dispatched,
			}));
		},
	};

	const cancel = {
		name: "todo_cancel",
		label: "Todo Cancel",
		loadMode: "essential",
		description: "Steward: abort an active/queued Worker slot (W-xxx) or mark an unscheduled Todo (T-xxx) blocked.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["id"],
			properties: {
				id: { type: "string", description: "Worker ID ('W-001') or Todo ID ('T-001')." },
				reason: { type: "string", description: "Optional factual cancellation note." },
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["steward"], "todo_cancel");
			if (denied) return formatResult(denied, () => "");
			return formatResult(station.executeCancel(params), toolText.cancel);
		},
	};

	const ack = {
		name: "todo_ack",
		label: "Todo Acknowledge",
		loadMode: "essential",
		description: "Steward: dismiss standalone Worker Assumptions (`A-xxx`) when no Todo status update, derived Todo citation, or re-dispatch is needed (those resolve `A-xxx` automatically).",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["todos"],
			properties: {
				todos: {
					type: "array",
					minItems: 1,
					items: { type: "string" },
					description: "Array of Assumption IDs (e.g. ['A-001', 'A-002']) to mark acknowledged.",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["steward"], "todo_ack");
			if (denied) return formatResult(denied, () => "");
			return formatResult(station.executeAck(params), toolText.ack);
		},
	};

	const side = {
		name: "todo_side",
		label: "Todo Side Assumption",
		loadMode: "essential",
		description:
			"Worker -> Steward mid-run Assumption (`A-xxx`) channel: stream early partial completions, counter-intuitive discoveries, or blockers linked to `todos` IDs while continuing work. Do not call at final exit if your final task response already reports the result.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["todos", "body"],
			properties: {
				todos: {
					type: "array",
					minItems: 1,
					items: { type: "string" },
					description: "Associated entity IDs (e.g. ['T-001']) whose transitive closure frames this Assumption.",
				},
				body: {
					type: "string",
					description: "Raw verification output, exact coordinates, facts, or blocker evidence (no prose fluff).",
				},
			},
		},
		execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = resolveIdentity(host.session.roleOf(ctx));
			const denied = requireRole(identity, ["worker"], "todo_side");
			if (denied) return formatResult(denied, () => "");
			const res = station.executeSide(identity.workerId, identity.epoch, params);
			return formatResult(res, toolText.side, (out) => ({ assumptionId: out.assumption.id }));
		},
	};

	return Object.freeze([dispatch, resurrect, cancel, ack, side]);
}
