// Bidirectional bridge over omp 19.3's reactive built-in `Composer`.
//
// In omp 19.3+, extensions observe and drive the single built-in Composer
// directly instead of subclassing `CustomEditor`:
// - `composer.text()` / `composer.cursor()` / `composer.chips()` are reactive signals;
// - `composer.completing()` + the `<overlay key="complete">` / `<picker key="complete">`
//   subtree expose the live slash and mention completion items;
// - dispatching a field `edit` event for bare `/...` tokens runs `Composer.#onEdit`
//   and triggers native slash-command completion without echoing back to Web.
//
// This file owns *binding* only: subscriptions, throttling, and the handle the
// host drives. Every read of the composer lives in `./composer-state.mjs`.

import {
	dispatchRemoteSlashEdit,
	extractCompletionState,
	isSubmitDisabled,
	readComposerCursor,
	readComposerText,
	readPasteTexts,
} from "./composer-state.mjs";

export { extractCompletionState };

const COMPOSER_BRIDGE = Symbol.for("herd.omp.ui.composerBridge");
const COMPLETION_THROTTLE_MS = 60;

/**
 * Attach a bidirectional draft, attachment, submission and completion bridge
 * to one live omp 19.3 `Composer` instance.
 */
export function bindComposerBridge({ composer, bridge, reactive, dispatch } = {}) {
	if (!composer || typeof composer.setText !== "function") return null;
	const previous = composer[COMPOSER_BRIDGE];
	if (previous && typeof previous.dispose === "function") previous.dispose();

	const state = {
		bridge: bridge ?? null,
		remote: false,
		disposed: false,
		lastDraftSig: "",
		lastCompletionSig: "",
		lastCompletionAt: 0,
		completionTimer: null,
		disposeReactive: null,
		unsubscribeEdit: null,
	};

	const draftPayload = () => {
		const text = readComposerText(composer);
		const cursor = readComposerCursor(composer, text);
		const images = Array.isArray(composer.pendingImages) ? [...composer.pendingImages] : [];
		const texts = readPasteTexts(composer);
		return { text, cursor, images, texts, composer: {} };
	};

	const draftSignature = (payload) =>
		`${payload.text}\0${payload.cursor.line}:${payload.cursor.col}\0${payload.images.length}\0${payload.texts.length}`;

	const pushDraft = ({ force = false } = {}) => {
		if (state.disposed || state.remote || !state.bridge) return;
		const payload = draftPayload();
		const sig = draftSignature(payload);
		if (!force && sig === state.lastDraftSig) return;
		state.lastDraftSig = sig;
		try {
			state.bridge.draft?.(payload);
		} catch {
			// Draft mirroring must never break terminal editing.
		}
	};

	const pushCompletion = ({ fresh = false } = {}) => {
		if (state.disposed || !state.bridge) return;
		const now = Date.now();
		if (!fresh && now - state.lastCompletionAt < COMPLETION_THROTTLE_MS) return;
		const completion = extractCompletionState(composer);
		if (!completion) return;
		const sig = JSON.stringify(completion);
		if (!fresh && sig === state.lastCompletionSig) return;
		state.lastCompletionAt = now;
		state.lastCompletionSig = sig;
		try {
			state.bridge.completion?.(completion);
		} catch {
			// Completion mirroring must never break terminal editing.
		}
	};

	const refreshCompletion = ({ fresh = false } = {}) => {
		pushCompletion({ fresh });
		clearTimeout(state.completionTimer);
		if (!state.disposed) {
			state.completionTimer = setTimeout(() => pushCompletion({ fresh: true }), 120);
			state.completionTimer.unref?.();
		}
	};

	// Seed baseline so attaching to an existing session does not emit a spurious echo.
	state.lastDraftSig = draftSignature(draftPayload());

	if (typeof reactive?.createRoot === "function" && typeof reactive?.effect === "function") {
		state.disposeReactive = reactive.createRoot((dispose) => {
			let firstDraft = true;
			reactive.effect(() => {
				// Reading these signals is what subscribes the effect to them.
				readComposerText(composer);
				void readComposerCursor(composer, readComposerText(composer));
				void readPasteTexts(composer).length;
				if (firstDraft) {
					firstDraft = false;
					return;
				}
				pushDraft();
			});
			let firstCompletion = true;
			reactive.effect(() => {
				// Reading `completing()` subscribes the effect to completion state.
				const open = typeof composer.completing === "function" ? composer.completing() : false;
				if (open) extractCompletionState(composer);
				if (firstCompletion) {
					firstCompletion = false;
					return;
				}
				pushCompletion({ fresh: true });
			});
			return dispose;
		});
	}

	if (typeof composer.addEditListener === "function") {
		state.unsubscribeEdit = composer.addEditListener(() => {
			pushDraft();
			refreshCompletion();
		});
	}

	const handle = {
		composer,
		get disableSubmit() {
			return isSubmitDisabled(composer);
		},
		get pendingImages() {
			if (!Array.isArray(composer.pendingImages)) composer.pendingImages = [];
			return composer.pendingImages;
		},
		get pendingImageLinks() {
			if (!Array.isArray(composer.pendingImageLinks)) composer.pendingImageLinks = [];
			return composer.pendingImageLinks;
		},
		get pendingTexts() {
			return readPasteTexts(composer);
		},
		getText() {
			return readComposerText(composer);
		},
		getCursor() {
			return readComposerCursor(composer, readComposerText(composer));
		},
		setText(text, options) {
			composer.setText(typeof text === "string" ? text : String(text ?? ""));
			if (options?.cursor === "start") composer.setCursor?.(0);
		},
		clearDraft() {
			if (typeof composer.clearDraft === "function") composer.clearDraft({ recall: false });
			else composer.setText("");
		},
		insertText(text) {
			if (typeof composer.insertText === "function") composer.insertText(text);
			else composer.setText(`${readComposerText(composer)}${text}`);
		},
		attachImage({ mimeType, data }) {
			const image = { type: "image", mimeType, data };
			if (typeof composer.insertAtom === "function" && typeof composer.chipLabel === "function") {
				const index = handle.pendingImages.length + 1;
				const label = composer.chipLabel("image", index);
				composer.insertAtom(label, `[Image #${index}]`, { kind: "image", image });
				return;
			}
			handle.pendingImages.push(image);
			handle.pendingImageLinks.push(undefined);
			handle.insertText(`[Image #${handle.pendingImages.length}]`);
		},
		insertTextAttachment(content, expansion) {
			composer.insertTextAttachment(content, expansion);
		},
		applyRemoteDraft({ text } = {}) {
			if (typeof text !== "string") return false;
			const slashToken = /^\/(?!\/)\S*$/.test(text);
			state.remote = true;
			try {
				const routed = slashToken && dispatchRemoteSlashEdit(composer, text, dispatch);
				if (!routed) composer.setText(text);
				state.lastDraftSig = draftSignature(draftPayload());
			} finally {
				state.remote = false;
			}
			refreshCompletion({ fresh: true });
			return readComposerText(composer) === text;
		},
		submitRemote(text) {
			if (typeof text === "string" && readComposerText(composer) !== text) {
				state.remote = true;
				try {
					composer.setText(text);
				} finally {
					state.remote = false;
				}
			}
			composer.submit();
			pushDraft({ force: true });
			refreshCompletion({ fresh: true });
		},
		submit() {
			composer.submit();
			pushDraft({ force: true });
			refreshCompletion({ fresh: true });
		},
		refreshCompletion,
		setBridge(nextBridge) {
			state.bridge = nextBridge ?? null;
		},
		dispose() {
			if (state.disposed) return;
			state.disposed = true;
			clearTimeout(state.completionTimer);
			state.completionTimer = null;
			state.disposeReactive?.();
			state.disposeReactive = null;
			state.unsubscribeEdit?.();
			state.unsubscribeEdit = null;
			if (composer[COMPOSER_BRIDGE] === handle) {
				delete composer[COMPOSER_BRIDGE];
			}
		},
	};

	Object.defineProperty(composer, COMPOSER_BRIDGE, {
		value: handle,
		configurable: true,
		writable: true,
	});
	return handle;
}
