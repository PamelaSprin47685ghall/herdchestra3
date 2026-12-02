import { failure } from "./primitives.mjs";

export function formatResult(result, renderText, details) {
	if (!result?.ok) {
		const code = result?.code ?? "ERROR";
		const message = result?.message ?? "Operation failed.";
		return { content: [{ type: "text", text: `Error [${code}]: ${message}` }], isError: true, details: { code } };
	}
	return { content: [{ type: "text", text: renderText(result) }], details: details?.(result) };
}

export const toolText = Object.freeze({
	triage(out) {
		const emitted = out.emitted.map((card) => card.id).join(",");
		const head = out.emitted.length ? (out.consumed.length ? `${out.consumed.join(",")}→${emitted}` : `emit:${emitted}`) : `ack:${out.consumed.join(",")}`;
		return `${head}${out.dispatched.length ? `; run:${out.dispatched.join(",")}` : ""}`;
	},
	cancel: (out) => `${out.card.id}→cancelled`,
	resurrect: (out) => `${out.card.id}→todo${out.unchanged ? "" : `(resurrect#${out.card.resurrectCount})`}${out.dispatched.length ? `; run:${out.dispatched.join(",")}` : ""}`,
	propose: (out) => `side:${out.triageIds.join(",")}`,
	finish: (out) => `${out.card.id}→${out.card.column}${out.triageItem ? `; side:${out.triageItem.id}` : ""}`,
	verdict: (out) => `${out.card.id}→${out.card.column}(r${out.card.revisions})${out.triageItem ? `; side:${out.triageItem.id}` : ""}`,
});
export const emittedDetails = (out) => ({ emitted: out.emitted.map(({ id }) => ({ id })) });
export const terminalDetails = (out) => ({ stopLoop: out.stopLoop });

export function resolveIdentity(raw) {
	if (!raw || typeof raw !== "object") return { role: "steward", cardId: null, epoch: null };
	return { role: raw.role ?? "steward", cardId: raw.cardId ?? null, epoch: typeof raw.epoch === "number" ? raw.epoch : null };
}

export function requireRole(identity, allowed, toolName) {
	if (!allowed.includes(identity.role)) return failure("ROLE_FORBIDDEN", `Tool "${toolName}" is restricted to [${allowed.join(", ")}]; current role is "${identity.role}".`);
	return null;
}
