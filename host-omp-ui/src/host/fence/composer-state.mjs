// Reading a live omp 19.3 built-in `Composer`: pure readers and pure
// extraction of its completion popup.
//
// Every function takes the composer (or a node from its tree) and reads. None
// writes, subscribes, or holds state; the binding mechanics live in
// `./editor.mjs`.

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

function findNode(root, matches, depth = 0) {
	if (!root || depth > 6) return null;
	if (matches(root)) return root;
	const children = typeof root.children === "function" ? root.children() : [];
	for (const child of children) {
		const found = findNode(child, matches, depth + 1);
		if (found) return found;
	}
	return null;
}

const hasKey = (key) => (node) => typeof node.key === "function" && node.key() === key;
const hasKind = (kind) => (node) => node.kind === kind;

function activeTokenBeforeCaret(composer) {
	const text = typeof composer?.text === "function" ? composer.text() : "";
	const caret = typeof composer?.cursor === "function" ? composer.cursor() : text.length;
	const before = text.slice(0, Math.max(0, Math.min(text.length, caret)));
	const match = /(?:^|\s)(\S*)$/.exec(before);
	return match ? match[1] : "";
}

function pickerCompletion(popup, composer) {
	const props = typeof popup.props === "function" ? popup.props() ?? {} : {};
	const rawItems = Array.isArray(props.items) ? props.items : [];
	const items = rawItems.slice(0, 50).map((item) => {
		const value = String(item?.id ?? item?.value ?? "");
		const label = spansToPlain(item?.title ?? item?.label) || value;
		const description = spansToPlain(item?.detail ?? item?.subtitle ?? item?.description) || undefined;
		const hint = spansToPlain(item?.meta ?? item?.hint) || undefined;
		return { value, label, ...(description ? { description } : {}), ...(hint ? { hint } : {}), disabled: item?.disabled === true };
	});
	const selected = typeof props.selected === "string" ? props.selected : null;
	return {
		open: true,
		prefix: typeof props.query === "string" ? props.query : activeTokenBeforeCaret(composer),
		items,
		selectedIndex: selected == null ? -1 : items.findIndex((item) => item.value === selected),
		enterAccepts: items.length > 0,
	};
}

function listCompletion(listNode, composer) {
	const listProps = typeof listNode.props === "function" ? listNode.props() ?? {} : {};
	const rawChildren = typeof listNode.children === "function" ? listNode.children() : [];
	const items = rawChildren.slice(0, 50).map((itemNode) => {
		const itemProps = typeof itemNode.props === "function" ? itemNode.props() ?? {} : {};
		const value = String((typeof itemNode.key === "function" ? itemNode.key() : undefined) ?? itemProps.value ?? "");
		const label = String((itemProps.term?.label ?? spansToPlain(itemProps.label)) || value);
		const description = String(itemProps.term?.detail ?? spansToPlain(itemProps.detail) ?? "").trim() || undefined;
		const hint = spansToPlain(itemProps.value).trim() || undefined;
		return { value, label, ...(description ? { description } : {}), ...(hint ? { hint } : {}), disabled: itemProps.disabled === true };
	});
	const selected = typeof listProps.selected === "string" ? listProps.selected : null;
	return {
		open: true,
		prefix: activeTokenBeforeCaret(composer),
		items,
		selectedIndex: selected == null ? -1 : items.findIndex((item) => item.value === selected),
		enterAccepts: items.length > 0,
	};
}

/**
 * Read the live completion popup from omp 19.3's Composer node tree.
 */
export function extractCompletionState(composer) {
	if (!composer) return null;
	const open = typeof composer.completing === "function" ? composer.completing() === true : false;
	if (!open) return { open: false, prefix: "", items: [], selectedIndex: -1, enterAccepts: false };
	const popup = findNode(composer.node, hasKey("complete"));
	if (!popup) {
		return { open: true, prefix: activeTokenBeforeCaret(composer), items: [], selectedIndex: -1, enterAccepts: false };
	}
	if (popup.kind === "picker") return pickerCompletion(popup, composer);
	const listNode = findNode(popup, hasKind("list"));
	if (!listNode) {
		return { open: true, prefix: activeTokenBeforeCaret(composer), items: [], selectedIndex: -1, enterAccepts: false };
	}
	return listCompletion(listNode, composer);
}

export function readComposerText(composer) {
	if (typeof composer?.text === "function") return String(composer.text() ?? "");
	if (typeof composer?.getText === "function") return String(composer.getText() ?? "");
	return "";
}

export function readComposerCursor(composer, text) {
	if (typeof composer?.cursor === "function") return offsetToCursor(text, composer.cursor());
	if (typeof composer?.getCursor === "function") return composer.getCursor() ?? { line: 0, col: 0 };
	return offsetToCursor(text, text.length);
}

export function readPasteTexts(composer) {
	if (typeof composer?.chips === "function") {
		return composer
			.chips()
			.filter((atom) => atom?.kind === "paste")
			.map((atom) => String(atom.expansion ?? atom.content ?? ""));
	}
	return Array.isArray(composer?.pendingTexts) ? [...composer.pendingTexts] : [];
}

export function isSubmitDisabled(composer) {
	if (composer?.disableSubmit === true) return true;
	const fieldProps = typeof composer?.field?.props === "function" ? composer.field.props() : null;
	return Boolean(fieldProps && "sendable" in fieldProps && fieldProps.sendable === false);
}

/**
 * Route a bare `/...` token through the field's own `edit` event so the native
 * slash-command completion runs, without echoing the edit back to the web.
 */
export function dispatchRemoteSlashEdit(composer, text, dispatch) {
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
