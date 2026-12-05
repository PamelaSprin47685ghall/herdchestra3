// Pure formatting & role guards for Herdchestra 3 tools.

import { failure } from "./primitives.mjs";
import { renderClosureYaml, renderYamlView } from "./yaml-view.mjs";

export function formatResult(result, renderText, details) {
	if (!result?.ok) {
		const code = result?.code ?? "ERROR";
		const message = result?.message ?? "Operation failed.";
		return {
			content: [{ type: "text", text: `Error [${code}]: ${message}` }],
			isError: true,
			details: { code, ...(result?.details ? { info: result.details } : {}) },
		};
	}
	return {
		content: [{ type: "text", text: renderText(result) }],
		details: details?.(result),
	};
}

export const toolText = Object.freeze({
	dispatch(out) {
		return renderYamlView({
			worker: out.worker.id,
			status: out.dispatched.includes(out.worker.id) ? "running" : out.worker.status,
			todos: out.worker.todos,
			...(out.worker.model ? { model: out.worker.model } : {}),
			closure: out.closurePreview,
		});
	},
	resurrect(out) {
		return renderYamlView({
			worker: out.worker.id,
			resurrectCount: out.worker.resurrectCount,
			unchanged: out.unchanged,
			todos: out.worker.todos,
			dispatched: out.dispatched,
		});
	},
	cancel(out) {
		if (out.cancelledWorker) {
			return `${out.cancelledWorker.id} -> cancelled`;
		}
		return `${out.blockedTodo.id} -> blocked`;
	},
	ack(out) {
		return `ack: ${out.acked.join(", ")}`;
	},
	side(out) {
		return renderYamlView({
			assumption: out.assumption.id,
			from: out.assumption.fromWorkerId,
			key: out.assumption.key,
		});
	},
});

export function closureObjectOf(nodes, state) {
	const text = renderClosureYaml(nodes, state);
	return text;
}

export function resolveIdentity(raw) {
	if (!raw || typeof raw !== "object") {
		return { role: "steward", workerId: null, epoch: null, sessionKey: "steward" };
	}
	const role = raw.role ?? "steward";
	const workerId = raw.workerId ?? raw.cardId ?? null;
	return {
		role,
		workerId,
		epoch: typeof raw.epoch === "number" ? raw.epoch : null,
		sessionKey: raw.sessionKey ?? workerId ?? role,
		subscriberId: raw.subscriberId ?? null,
	};
}

export function requireRole(identity, allowed, toolName) {
	if (!allowed.includes(identity.role)) {
		return failure(
			"ROLE_FORBIDDEN",
			`Tool "${toolName}" is restricted to [${allowed.join(", ")}]; current role is "${identity.role}".`,
		);
	}
	return null;
}
