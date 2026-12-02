// TSP event routing: the pure decision layer between a web frame and the live
// reactive `Surface`.
//
// Nothing here creates a watcher or holds state: a routing function is given
// the current runtime handles and one web event, and answers whether the event
// was accepted. The reconciler/scheduler mechanics live in `./surface.mjs`.

function toUiEvent(event, key, resolveItem) {
	switch (event.ev) {
		case "toggle": {
			const name = "open" in event ? event.item : event.key;
			return {
				type: "toggle",
				key,
				collapsed: "open" in event ? !event.open : Boolean(event.collapsed),
				...(name === undefined ? {} : { item: name }),
			};
		}
		case "select":
			return { type: "select", key, item: resolveItem(event.item ?? event.id) };
		case "activate":
			return { type: "activate", key, item: resolveItem(event.item ?? event.id) };
		case "action":
			return {
				type: "action",
				key,
				act: String(event.act ?? ""),
				mods: Array.isArray(event.mods) ? event.mods : [],
				...(event.value === undefined ? {} : { value: event.value }),
				...(event.checked === undefined ? {} : { checked: event.checked }),
			};
		case "change":
			if (typeof event.text === "string") return { type: "docChange", key, text: event.text };
			return "item" in event
				? { type: "change", key, item: resolveItem(event.item), value: event.value ?? null }
				: { type: "change", key, value: event.value ?? null };
		case "comment":
			return typeof event.comment === "string"
				? { type: "commentNote", key, comment: event.comment, note: String(event.note ?? "") }
				: {
						type: "comment",
						key,
						quote: String(event.quote ?? ""),
						at: Number(event.at ?? 0),
						note: String(event.note ?? ""),
					};
		case "uncomment":
			return { type: "uncomment", key, comment: String(event.comment ?? "") };
		case "editing":
			return { type: "editing", key, on: Boolean(event.on) };
		case "edit":
			return {
				type: "edit",
				key,
				from: Number(event.from ?? 0),
				to: Number(event.to ?? 0),
				text: String(event.text ?? ""),
				cursor: Number(event.cursor ?? 0),
				len: Number(event.len ?? 0),
			};
		case "undo":
			return { type: "undo", key };
		case "send":
			return { type: "send", key, text: String(event.text ?? "") };
		case "focus":
			return { type: "focus", key };
		default:
			return null;
	}
}

function resolveFocusPath(surface, reconciler, dispatch) {
	const focused = surface?.focused?.();
	if (!focused) return [];
	const id = reconciler?.idOf?.(focused);
	const described = id === undefined ? null : reconciler?.resolve?.({ id });
	if (described) return described;
	if (typeof dispatch?.pathTo === "function") {
		for (const roots of [surface.layer?.() ?? [], surface.dock?.() ?? [], surface.main?.() ?? []]) {
			const path = dispatch.pathTo(roots, focused);
			if (path.length > 0) return path;
		}
	}
	return [focused];
}

// A shell without `input()` (a headless surface) gets decoded keys delivered
// through the focus path instead.
function deliverInputFallback(inputEvent, surface, shell, reconciler, dispatch) {
	const path = resolveFocusPath(surface, reconciler, dispatch);
	const focused = path.at(-1);
	const pageRows = Math.max(1, (Number(shell?.size?.()?.rows) || 24) - 2);
	const wctx = () =>
		dispatch.widgetContext?.(path, {
			focus: (next) => surface?.focus?.(next),
			pageRows,
		});
	if (inputEvent.type === "key") {
		if (dispatch.bubbleKey?.(path, inputEvent.key)) return;
		if (focused && dispatch.widgetFor?.(focused)?.key?.(focused, inputEvent.key, wctx())) return;
	} else if (inputEvent.type === "paste") {
		if (dispatch.bubblePaste?.(path, inputEvent.paste)) return;
		if (focused) dispatch.widgetFor?.(focused)?.paste?.(focused, inputEvent.paste, wctx());
	}
}

// A `send` only lands on a sendable editor/input field: the browser cannot
// submit a hidden, disabled, or read-only one.
function acceptsSend(field, text) {
	if (!field || (field.kind !== "editor" && field.kind !== "input")) return false;
	const props = typeof field.props === "function" ? field.props() ?? {} : {};
	if (props.sendable !== true || props.readonly || props.hidden || props.disabled === true) return false;
	return typeof text === "string" && text.trim() !== "";
}

// An edit/undo that replaces the whole field clears a stale selection anchor.
function clearStaleSelection(field, ui) {
	const selection = field?.fieldSelection;
	if (!selection || selection.anchor === null || (ui.type !== "edit" && ui.type !== "undo")) return;
	const props = typeof field.props === "function" ? field.props() ?? {} : {};
	const text = typeof props.text === "string" ? props.text : "";
	if (ui.type === "undo" || ui.len === text.length) selection.anchor = null;
}

// Focus may only leave a modal overlay once the modal itself has allowed it.
function focusTarget(field, surface, reconciler, dispatch, path) {
	const focusPath = resolveFocusPath(surface, reconciler, dispatch);
	const modal = focusPath.findLast((node) => {
		if (node?.kind !== "overlay") return false;
		const props = typeof node.props === "function" ? node.props() ?? {} : {};
		return props.modal === true && !props.hidden;
	});
	if (!modal || path.includes(modal)) surface.focus(field);
}

/**
 * Route one Web TSP event or raw key sequence into omp 19.3's reactive Surface.
 *
 * @returns {{ ok: boolean }} whether the event was accepted
 */
export function routeSurfaceEvent({ reconciler, shell, surface, dispatch, reactive, onAfterInput, event } = {}) {
	if (!event || typeof event !== "object") return { ok: false };
	const runBatch = typeof reactive?.batch === "function" ? reactive.batch : (fn) => fn();

	if (event.ev === "raw_keys" || event.ev === "keys") {
		if (typeof event.data !== "string" || !event.data) return { ok: false };
		if (typeof dispatch?.decodeInput !== "function") return { ok: false };
		const canShellInput = typeof shell?.input === "function";
		if (!canShellInput && !surface) return { ok: false };
		const decoded = dispatch.decodeInput(event.data);
		runBatch(() => {
			for (const inputEvent of decoded) {
				if (canShellInput) shell.input(inputEvent);
				else deliverInputFallback(inputEvent, surface, shell, reconciler, dispatch);
			}
		});
		onAfterInput?.();
		return { ok: true };
	}

	if (typeof event.id !== "string" || !event.id) return { ok: false };
	const path = reconciler?.resolve?.({ id: event.id });
	if (!Array.isArray(path) || path.length === 0) return { ok: false };
	if (typeof dispatch?.bubbleEvent !== "function") return { ok: false };

	const field = path.at(-1);
	if (event.ev === "send" && !acceptsSend(field, event.text)) return { ok: false };

	const key = typeof dispatch.keypathOf === "function" ? dispatch.keypathOf(path) : "";
	const resolveItem = (rawItem) => {
		const raw = typeof rawItem === "string" ? rawItem : event.id;
		return typeof reconciler?.itemKey === "function" ? reconciler.itemKey(event.id, raw) : raw;
	};
	const ui = toUiEvent(event, key, resolveItem);
	if (!ui) return { ok: false };

	runBatch(() => {
		clearStaleSelection(field, ui);
		const handled = dispatch.bubbleEvent(path, ui);
		if (!handled && ui.type === "focus" && typeof surface?.focus === "function") {
			focusTarget(field, surface, reconciler, dispatch, path);
		}
	});
	onAfterInput?.();
	return { ok: true };
}
