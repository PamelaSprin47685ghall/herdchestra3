// Composer tickets: one browser submission or draft write against the live
// editor / pi session. Each method crosses at most one await boundary and
// answers with a discriminated result; failures are diagnosed, never thrown.

import { decodeAttachments, decodeText } from "./attachments.mjs";

const TEXTUAL = (item) => item.mimeType.startsWith("text/");
const IMAGE = (item) => item.mimeType.startsWith("image/");

// A captured editor that can take attachments either through `attachImage` or
// through its raw pending-image arrays.
function canAttach(editor) {
	return (
		typeof editor?.attachImage === "function" ||
		(typeof editor?.insertText === "function" && Array.isArray(editor?.pendingImageLinks))
	);
}

function editorReady(editor, decoded) {
	return (
		editor &&
		typeof editor.setText === "function" &&
		typeof editor.getText === "function" &&
		typeof editor.insertTextAttachment === "function" &&
		Array.isArray(editor.pendingImages) &&
		(!decoded.some(IMAGE) || canAttach(editor)) &&
		(typeof editor.submitRemote === "function" || typeof editor.submit === "function")
	);
}

// A submission that writes attachments has no admission receipt: the host may
// still reject it. Restore the previous draft on a throw, then rethrow.
function submitWithAttachments(editor, content, decoded) {
	const previousText = editor.getText();
	const previousCursor = editor.getCursor?.();
	if ((previousText && previousText !== content) || editor.pendingImages.length || editor.pendingTexts?.length) {
		return { ok: false, code: "draft_conflict" };
	}
	try {
		editor.setText(content);
		for (const item of decoded) {
			if (IMAGE(item)) {
				if (typeof editor.attachImage === "function") {
					editor.attachImage({ mimeType: item.mimeType, data: item.data });
				} else {
					editor.pendingImages.push({ type: "image", mimeType: item.mimeType, data: item.data });
					editor.pendingImageLinks.push(undefined);
					editor.insertText(`[Image #${editor.pendingImages.length}]`);
				}
			} else editor.insertTextAttachment(decodeText(item.bytes));
		}
		const text = typeof editor.getText === "function" ? editor.getText() : content;
		if (typeof editor.submitRemote === "function") editor.submitRemote(text);
		else editor.submit();
		// Keep the browser's attachment copy: the host may still reject it.
		return { ok: false, code: "submission_unconfirmed" };
	} catch (error) {
		try {
			if (typeof editor.clearDraft === "function") editor.clearDraft();
			else {
				editor.pendingImages.length = 0;
				if (Array.isArray(editor.pendingImageLinks)) editor.pendingImageLinks.length = 0;
				if (Array.isArray(editor.pendingTexts)) editor.pendingTexts.length = 0;
			}
			const atStart = previousCursor?.line === 0 && previousCursor?.col === 0;
			editor.setText(previousText, { cursor: atStart ? "start" : "end" });
		} catch {
			// Preserve the original failure.
		}
		throw error;
	}
}

export function createComposerTickets({ pi, ctx, getEditor, userAbort, fail } = {}) {
	return {
		async submitComposerTicket({ text, mode, attachments = [] } = {}) {
			try {
				let content = typeof text === "string" ? text : String(text ?? "");
				const checked = decodeAttachments(attachments);
				if (!checked.ok) return checked;
				const decoded = checked.decoded;

				if (mode === "steer" || mode === "followUp") {
					if (typeof pi?.sendUserMessage !== "function") return { ok: false, code: "unsupported" };
					if (decoded.length === 0) {
						await pi.sendUserMessage(content, { deliverAs: mode });
						return { ok: true };
					}
					const texts = [content, ...decoded.filter(TEXTUAL).map((item) => decodeText(item.bytes))].filter(Boolean);
					const blocks = [
						...(texts.length ? [{ type: "text", text: texts.join("\n\n") }] : []),
						...decoded.filter(IMAGE).map((item) => ({ type: "image", mimeType: item.mimeType, data: item.data })),
					];
					await pi.sendUserMessage(blocks, { deliverAs: mode });
					return { ok: true };
				}

				const editor = getEditor();
				if (editor?.disableSubmit) return { ok: false, code: "editor_not_ready" };
				if (decoded.length) {
					if (!editorReady(editor, decoded)) return { ok: false, code: "editor_unavailable" };
					return submitWithAttachments(editor, content, decoded);
				}

				if (typeof editor?.submitRemote === "function") {
					editor.submitRemote(content);
					return { ok: true };
				}
				// A captured host editor without `submitRemote` still supports the
				// exact TUI path (slash commands, `!`/`$`, queueing) via set + submit.
				if (typeof editor?.setText === "function" && typeof editor?.submit === "function") {
					if (typeof editor.getText !== "function" || editor.getText() !== content) editor.setText(content);
					editor.submit();
					return { ok: true };
				}
				// Slash commands and shell escapes only work through the real
				// composer; silently sending them as chat text would be wrong.
				if (/^[/!$]/.test(content.trimStart())) return { ok: false, code: "editor_unavailable" };
				if (typeof pi?.sendUserMessage !== "function") return { ok: false, code: "unsupported" };
				await pi.sendUserMessage(content);
				return { ok: true };
			} catch (error) {
				return fail("submit-composer", error);
			}
		},

		async syncEditorDraftTicket({ text } = {}) {
			try {
				const expected = typeof text === "string" ? text : "";
				const editor = getEditor();
				const verify = () =>
					typeof editor.getText === "function" && editor.getText() !== expected
						? { ok: false, code: "unverified" }
						: { ok: true };
				if (typeof editor?.applyRemoteDraft === "function") {
					if (editor.applyRemoteDraft({ text: expected }) === false) return { ok: false, code: "unverified" };
					return verify();
				}
				if (typeof editor?.setText === "function") {
					editor.setText(expected);
					return verify();
				}
				return { ok: false, code: "no-editor" };
			} catch (error) {
				return fail("sync-draft", error);
			}
		},

		async abortSessionTicket() {
			try {
				if (typeof ctx?.abort !== "function") return { ok: false, code: "unsupported" };
				if (typeof userAbort === "function") {
					try {
						userAbort(ctx, { kind: "USER_ABORT", source: "web" });
					} catch (error) {
						return fail("abort-gate", error);
					}
				}
				ctx.abort();
				return { ok: true };
			} catch (error) {
				return fail("abort", error);
			}
		},
	};
}
