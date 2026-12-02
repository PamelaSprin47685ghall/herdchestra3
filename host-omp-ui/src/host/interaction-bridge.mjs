// Web ↔ TUI dialog bridge: the browser half of the dialog race.
//
// The station owns the interaction ledger (which dialogs are open). This module
// owns the complementary fact: which browser promises are waiting, and how each
// is released. Every path — answer, host rejection, abort, terminal cancel —
// takes the request out of the table exactly once. Station calls are
// best-effort: a broken station must not break the dialog path.

import {
	buildDefaultFormData,
	parseAskHtmlForm,
} from "../station/domain/html-form-parser.mjs";
import { dialogPayload, recordOf, textOf } from "./tickets/dialog-protocol.mjs";
import { answerFor } from "./tickets/interaction-answer.mjs";
import { createPendingRequests } from "./tickets/pending-requests.mjs";

// A form dialog carries the parsed form itself; a parse failure still opens a
// (validating) dialog so the browser can show the problem instead of hanging.
function formRequest(kind, args) {
	try {
		const form = parseAskHtmlForm(String(args?.[0] ?? ""));
		return {
			form,
			formError: null,
			payload: {
				title: "表单",
				form: { contexts: form.contexts, fields: form.fields, defaults: buildDefaultFormData(form) },
			},
		};
	} catch (error) {
		return {
			form: null,
			formError: error,
			payload: { title: "表单", form: { contexts: [], fields: [], defaults: {} } },
		};
	}
}

function dialogRequest(kind, args) {
	if (kind === "formDialog") return formRequest(kind, args);
	const payload = dialogPayload(kind, args);
	return { form: null, formError: null, payload };
}

export function createUiBridge({ station, getServer } = {}) {
	const requests = createPendingRequests();

	// Every station call is best-effort; a broken station must not break the
	// dialog ledger.
	const closeQuietly = (id) => {
		try {
			station?.closeInteraction?.(id);
		} catch {
			// Closing is best-effort.
		}
	};
	const detachQuietly = (entry) => {
		try {
			entry.detachAbort?.();
		} catch {
			// Detaching a finished abort listener is best-effort.
		}
	};
	// Abort is always the same sequence: leave the table, close the host
	// interaction, reject the entry. An entry already gone is a no-op.
	const abort = (id) => {
		const entry = requests.take(id);
		if (!entry) return;
		closeQuietly(id);
		entry.reject(new Error("interaction aborted"));
	};

	return {
		hasClient() {
			return (getServer()?.clientCount ?? 0) > 0;
		},

		request(kind, args, { signal } = {}) {
			return new Promise((resolve, reject) => {
				const { form, formError, payload } = dialogRequest(kind, args);
				const requestId = requests.add({
					resolve,
					reject,
					kind,
					form,
					formError,
					questions: payload?.questions ?? [],
					options: payload?.options ?? [],
					prompt: kind === "approve" ? recordOf(args?.[0]) ?? {} : null,
					detachAbort: null,
				});
				let opened;
				try {
					opened = station?.openInteraction?.({ id: requestId, kind, payload }) ?? { ok: true };
				} catch {
					opened = { ok: true };
				}
				if (opened?.ok === false) {
					requests.take(requestId);
					reject(new Error(`interaction not opened: ${opened.code ?? "unknown"}`));
					return;
				}
				if (signal?.aborted) {
					abort(requestId);
					return;
				}
				if (signal?.addEventListener) {
					const onAbort = () => abort(requestId);
					signal.addEventListener("abort", onAbort, { once: true });
					const entry = requests.get(requestId);
					if (entry) entry.detachAbort = () => signal.removeEventListener?.("abort", onAbort);
				}
			});
		},

		kindOf(requestId) {
			return requests.get(requestId)?.kind;
		},

		resolve(requestId, payload) {
			const entry = requests.get(requestId);
			if (!entry) return { ok: false, code: "not_found" };
			const answer = answerFor(entry, payload);
			if (!answer.ok) return answer;
			requests.take(requestId);
			detachQuietly(entry);
			entry.resolve(answer.value);
			return { ok: true, kind: entry.kind, value: answer.value };
		},

		draft(input) {
			try {
				station?.onTuiDraftChanged?.(input);
			} catch {
				// Draft mirroring is best-effort.
			}
		},

		completion(input) {
			try {
				station?.onTuiCompletionChanged?.(input);
			} catch {
				// Completion mirroring is best-effort.
			}
		},

		mirror(name, args) {
			try {
				if (name === "notify") station?.onNotify?.(args?.[0], args?.[1]);
				else if (name === "setStatus") {
					// omp: setStatus(key, text). The web footer shows the text, not the key.
					const key = textOf(args?.[0]);
					const value = typeof args?.[1] === "string" ? args[1] : null;
					station?.onMetaUpdate?.({ setStatus: value, ...(key ? { statusKey: key } : {}) });
				} else if (name === "setWorkingMessage") {
					station?.onMetaUpdate?.({ setWorkingMessage: args?.[0] ?? null });
				} else if (name === "setWidget") {
					const content = args?.[1];
					if (content == null) station?.onWidgetUpdate?.(args?.[0], null);
					else if (Array.isArray(content) && content.every((line) => typeof line === "string")) {
						station?.onWidgetUpdate?.(args?.[0], content);
					}
					// Component-factory widgets are not serializable; they stay in the
					// TUI and surface overlay instead of being stringified.
				} else if (name === "setTitle") station?.onMetaUpdate?.({ title: args?.[0] ?? null });
			} catch {
				// Mirroring is best-effort.
			}
		},

		reject(requestId, error) {
			const entry = requests.take(requestId);
			if (!entry) return false;
			detachQuietly(entry);
			entry.reject(error ?? new Error("interaction cancelled"));
			return true;
		},

		cancel(requestId) {
			const targets = requestId ? [requestId] : requests.ids();
			for (const id of targets) {
				const entry = requests.take(id);
				if (!entry) continue;
				detachQuietly(entry);
				closeQuietly(id);
				entry.reject(new Error("interaction cancelled by the terminal"));
			}
		},
	};
}
