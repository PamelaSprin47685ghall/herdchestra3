// Bidirectional bridge over omp 19.3's reactive built-in `Composer`.
//
// In omp 19.3+, extensions observe and drive the single built-in Composer
// directly instead of subclassing `CustomEditor`:
// - `composer.text()` / `composer.cursor()` / `composer.chips()` are reactive signals;
// - `composer.completing()` + the `<overlay key="complete">` / `<picker key="complete">`
//   subtree expose the live slash and mention completion items;
// - dispatching a field `edit` event for bare `/...` tokens runs `Composer.#onEdit`
//   and triggers native slash-command completion without echoing back to Web.

const COMPOSER_BRIDGE = Symbol.for("herd.omp.ui.composerBridge");
const COMPLETION_THROTTLE_MS = 60;

function spansToPlain(value) {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value
		.map((part) => {
			if (typeof part === "string") return part;
			if (part && typeof part === "object") return String(part.t ?? part.text ?? "");
			return "";
		})
		.join("");
}

function offsetToCursor(text, offset) {
	const safeText = typeof text === "string" ? text : "";
	const clamped = Math.max(0, Math.min(safeText.length, Number(offset) || 0));
	const before = safeText.slice(0, clamped).split("\n");
	return { line: before.length - 1, col: before.at(-1).length };
}

function findNodeByKey(root, targetKey, depth = 0) {
	if (!root || depth > 6) return null;
	if (typeof root.key === "function" && root.key() === targetKey) return root;
	const children = typeof root.children === "function" ? root.children() : [];
	for (const child of children) {
		const found = findNodeByKey(child, targetKey, depth + 1);
		if (found) return found;
	}
	return null;
}

function findNodeByKind(root, targetKind, depth = 0) {
	if (!root || depth > 6) return null;
	if (root.kind === targetKind) return root;
	const children = typeof root.children === "function" ? root.children() : [];
	for (const child of children) {
		const found = findNodeByKind(child, targetKind, depth + 1);
		if (found) return found;
	}
	return null;
}

function activeTokenBeforeCaret(composer) {
	const text = typeof composer?.text === "function" ? composer.text() : "";
	const caret = typeof composer?.cursor === "function" ? composer.cursor() : text.length;
	const before = text.slice(0, Math.max(0, Math.min(text.length, caret)));
	const match = /(?:^|\s)(\S*)$/.exec(before);
	return match ? match[1] : "";
}

/**
 * Read the live completion popup from omp 19.3's Composer node tree.
 */
export function extractCompletionState(composer) {
	if (!composer) return null;
	const open = typeof composer.completing === "function" ? composer.completing() === true : false;
	if (!open) {
		return { open: false, prefix: "", items: [], selectedIndex: -1, enterAccepts: false };
	}
	const popup = findNodeByKey(composer.node, "complete");
	if (!popup) {
		return { open: true, prefix: activeTokenBeforeCaret(composer), items: [], selectedIndex: -1, enterAccepts: false };
	}
	if (popup.kind === "picker") {
		const props = typeof popup.props === "function" ? popup.props() ?? {} : {};
		const rawItems = Array.isArray(props.items) ? props.items : [];
		const items = rawItems.slice(0, 50).map((item) => {
			const value = String(item?.id ?? item?.value ?? "");
			const label = spansToPlain(item?.title ?? item?.label) || value;
			const description = spansToPlain(item?.detail ?? item?.subtitle ?? item?.description) || undefined;
			const hint = spansToPlain(item?.meta ?? item?.hint) || undefined;
			return {
				value,
				label,
				...(description ? { description } : {}),
				...(hint ? { hint } : {}),
				disabled: item?.disabled === true,
			};
		});
		const selected = typeof props.selected === "string" ? props.selected : null;
		const selectedIndex = selected == null ? -1 : items.findIndex((item) => item.value === selected);
		return {
			open: true,
			prefix: typeof props.query === "string" ? props.query : activeTokenBeforeCaret(composer),
			items,
			selectedIndex,
			enterAccepts: items.length > 0,
		};
	}

	const listNode = findNodeByKind(popup, "list");
	if (!listNode) {
		return { open: true, prefix: activeTokenBeforeCaret(composer), items: [], selectedIndex: -1, enterAccepts: false };
	}
	const listProps = typeof listNode.props === "function" ? listNode.props() ?? {} : {};
	const rawChildren = typeof listNode.children === "function" ? listNode.children() : [];
	const items = rawChildren.slice(0, 50).map((itemNode) => {
		const itemProps = typeof itemNode.props === "function" ? itemNode.props() ?? {} : {};
		const value = String((typeof itemNode.key === "function" ? itemNode.key() : undefined) ?? itemProps.value ?? "");
		const label = String((itemProps.term?.label ?? spansToPlain(itemProps.label)) || value);
		const description = String(itemProps.term?.detail ?? spansToPlain(itemProps.detail) ?? "").trim() || undefined;
		const hint = spansToPlain(itemProps.value).trim() || undefined;
		return {
			value,
			label,
			...(description ? { description } : {}),
			...(hint ? { hint } : {}),
			disabled: itemProps.disabled === true,
		};
	});
	const selected = typeof listProps.selected === "string" ? listProps.selected : null;
	const selectedIndex = selected == null ? -1 : items.findIndex((item) => item.value === selected);
	return {
		open: true,
		prefix: activeTokenBeforeCaret(composer),
		items,
		selectedIndex,
		enterAccepts: items.length > 0,
	};
}

function readComposerText(composer) {
	if (typeof composer?.text === "function") return String(composer.text() ?? "");
	if (typeof composer?.getText === "function") return String(composer.getText() ?? "");
	return "";
}

function readComposerCursor(composer, text) {
	if (typeof composer?.cursor === "function") return offsetToCursor(text, composer.cursor());
	if (typeof composer?.getCursor === "function") return composer.getCursor() ?? { line: 0, col: 0 };
	return offsetToCursor(text, text.length);
}

function readPasteTexts(composer) {
	if (typeof composer?.chips === "function") {
		return composer
			.chips()
			.filter((atom) => atom?.kind === "paste")
			.map((atom) => String(atom.expansion ?? atom.content ?? ""));
	}
	return Array.isArray(composer?.pendingTexts) ? [...composer.pendingTexts] : [];
}

function isSubmitDisabled(composer) {
	if (composer?.disableSubmit === true) return true;
	const fieldProps = typeof composer?.field?.props === "function" ? composer.field.props() : null;
	if (fieldProps && "sendable" in fieldProps && fieldProps.sendable === false) return true;
	return false;
}

function dispatchRemoteSlashEdit(composer, text, dispatch) {
	if (!composer?.node || !composer?.field) return false;
	if (
		typeof dispatch?.pathTo !== "function" ||
		typeof dispatch?.keypathOf !== "function" ||
		typeof dispatch?.bubbleEvent !== "function"
	) {
		return false;
	}
	const path = dispatch.pathTo([composer.node], composer.field);
	if (!Array.isArray(path) || path.length === 0) return false;
	const current = readComposerText(composer);
	return dispatch.bubbleEvent(path, {
		type: "edit",
		key: dispatch.keypathOf(path),
		from: 0,
		to: current.length,
		text,
		cursor: text.length,
		len: current.length,
	});
}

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
				const text = readComposerText(composer);
				const cursor = readComposerCursor(composer, text);
				const pasteCount = readPasteTexts(composer).length;
				void cursor;
				void pasteCount;
				if (firstDraft) {
					firstDraft = false;
					return;
				}
				pushDraft();
			});
			let firstCompletion = true;
			reactive.effect(() => {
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
