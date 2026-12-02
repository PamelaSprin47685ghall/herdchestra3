// Pure answer mapping for one pending web dialog: which web payload settles
// which dialog kind, and with what native value. No table, no promise, no I/O;
// the bridge owns the pending request, this module only says what an answer means.

import {
	approvalAnswer,
	askDialogAnswer,
	confirmAnswer,
	editorAnswer,
	formAnswer,
	recordOf,
	selectAnswer,
} from "./dialog-protocol.mjs";

const CANCELLED_VALUE = { approve: "deny", confirm: false };

/**
 * Interpret one web answer for a pending dialog entry.
 *
 * @param {{ kind: string, form?: object, formError?: unknown, questions?: unknown[], options?: unknown[], prompt?: object | null }} entry
 * @param {unknown} payload raw web answer
 * @returns {{ ok: true, value: unknown } | { ok: false, code: string }}
 */
export function answerFor(entry, payload) {
	const input = recordOf(payload) ?? {};
	if (input.cancelled === true) {
		return { ok: true, value: Object.hasOwn(CANCELLED_VALUE, entry.kind) ? CANCELLED_VALUE[entry.kind] : undefined };
	}
	switch (entry.kind) {
		case "formDialog": {
			const result = formAnswer(entry, input);
			return result.ok ? { ok: true, value: result.value } : result;
		}
		case "askDialog":
			return { ok: true, value: askDialogAnswer(entry, input) };
		case "approve":
			return { ok: true, value: approvalAnswer(entry.prompt, input.value ?? input.choice) };
		case "confirm":
			return { ok: true, value: confirmAnswer(input) };
		case "select":
			return { ok: true, value: selectAnswer(entry, input) };
		case "input":
		case "editor":
			return { ok: true, value: editorAnswer(input) };
		case "plan_review":
			return { ok: true, value: { choice: input.choice, input: input.input } };
		default:
			return { ok: true, value: input.value };
	}
}
