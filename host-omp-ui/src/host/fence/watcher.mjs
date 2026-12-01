// Reactive surface watcher and TSP event router for omp 19.3's `Surface`.
//
// Constructs a dedicated `Reconciler(surface, "s:web", env, schedule)` without
// touching `NativeBackend.start()`, keeping the local terminal renderer intact
// while streaming exact TSP tuple diffs and JSON-safe overlay summaries to Web.

function plainTitle(value) {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (Array.isArray(value)) {
		const joined = value
			.map((part) => (typeof part === "string" ? part : part && typeof part === "object" ? String(part.t ?? part.text ?? "") : ""))
			.join("")
			.trim();
		return joined || undefined;
	}
	return undefined;
}

function nodeTitle(node, depth = 0) {
	if (!node || depth > 2) return undefined;
	const props = typeof node.props === "function" ? node.props() ?? {} : {};
	const direct = plainTitle(props.title) ?? plainTitle(props.head) ?? plainTitle(props.label);
	if (direct) return direct;
	const children = typeof node.children === "function" ? node.children() : [];
	for (const child of children) {
		const found = nodeTitle(child, depth + 1);
		if (found) return found;
	}
	return undefined;
}

function summarizeLayerOverlays(surface, reconciler) {
	const rawLayer = typeof surface?.layer === "function" ? surface.layer() : [];
	if (!Array.isArray(rawLayer) || rawLayer.length === 0) return [];
	const seen = new Set();
	const out = [];
	for (const [index, node] of rawLayer.entries()) {
		if (!node || node.disposed) continue;
		const props = typeof node.props === "function" ? node.props() ?? {} : {};
		if (props.hidden === true) continue;
		const wireId = reconciler?.idOf?.(node);
		const nodeKey = typeof node.key === "function" ? node.key() : undefined;
		const baseId =
			(typeof wireId === "string" && wireId) ||
			(typeof nodeKey === "string" && nodeKey) ||
			`overlay-${index}`;
		let id = baseId;
		for (let suffix = 2; seen.has(id); suffix += 1) id = `${baseId}#${suffix}`;
		seen.add(id);
		const kind = typeof node.kind === "string" && node.kind ? node.kind : "overlay";
		const title = nodeTitle(node);
		out.push({ id, kind, ...(title ? { title } : {}) });
	}
	return out;
}

export function attachSurfaceWatcher({ surface, shell, ReconcilerClass, onFrame, env } = {}) {
	if (!surface || typeof ReconcilerClass !== "function") return null;

	let disposed = false;
	let pendingTick = false;
	let sequence = 0;
	let lastOverlayKey = "";
	let reconciler = null;

	const nativeEnv = env ?? {
		cols: () => {
			const cols = Number(shell?.size?.()?.columns);
			return Number.isFinite(cols) && cols > 0 ? cols : 120;
		},
		rows: () => {
			const rows = Number(shell?.size?.()?.rows);
			return Number.isFinite(rows) && rows > 0 ? rows : 40;
		},
		hasFeature: () => false,
	};

	const tick = () => {
		if (disposed || !reconciler) return;
		try {
			const frame = reconciler.reconcile();
			const ops = Array.isArray(frame) ? frame : (frame?.ops ?? []);
			const overlays = summarizeLayerOverlays(surface, reconciler);
			const overlayKey = overlays.map((item) => `${item.id}:${item.kind}:${item.title ?? ""}`).join("|");
			const overlaysChanged = overlayKey !== lastOverlayKey;
			if (ops.length > 0 || overlaysChanged) {
				lastOverlayKey = overlayKey;
				onFrame?.({ sf: "s:web", s: ++sequence, ops, overlays });
			}
		} catch {
			// A transient surface error must not tear down the terminal loop.
		}
	};

	const schedule = () => {
		if (disposed || pendingTick) return;
		pendingTick = true;
		queueMicrotask(() => {
			pendingTick = false;
			if (!disposed) tick();
		});
	};

	reconciler = new ReconcilerClass(surface, "s:web", nativeEnv, schedule);
	schedule();

	return {
		reconciler,
		tick,
		dispose() {
			if (disposed) return;
			disposed = true;
			reconciler?.dispose?.();
		},
	};
}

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

/**
 * Route one Web TSP event or raw key sequence into omp 19.3's reactive Surface.
 */
export function routeSurfaceEvent({
	reconciler,
	shell,
	surface,
	dispatch,
	reactive,
	onAfterInput,
	event,
} = {}) {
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

	if (event.ev === "send") {
		const field = path.at(-1);
		if (!field || (field.kind !== "editor" && field.kind !== "input")) return { ok: false };
		const props = typeof field.props === "function" ? field.props() ?? {} : {};
		if (
			props.sendable !== true ||
			props.readonly ||
			props.hidden ||
			props.disabled === true ||
			typeof event.text !== "string" ||
			event.text.trim() === ""
		) {
			return { ok: false };
		}
	}

	const key = typeof dispatch.keypathOf === "function" ? dispatch.keypathOf(path) : "";
	const resolveItem = (rawItem) => {
		const raw = typeof rawItem === "string" ? rawItem : event.id;
		return typeof reconciler?.itemKey === "function" ? reconciler.itemKey(event.id, raw) : raw;
	};
	const ui = toUiEvent(event, key, resolveItem);
	if (!ui) return { ok: false };

	runBatch(() => {
		const field = path.at(-1);
		const selection = field?.fieldSelection;
		if (selection && selection.anchor !== null && (ui.type === "edit" || ui.type === "undo")) {
			const props = typeof field.props === "function" ? field.props() ?? {} : {};
			const text = typeof props.text === "string" ? props.text : "";
			if (ui.type === "undo" || ui.len === text.length) selection.anchor = null;
		}
		const handled = dispatch.bubbleEvent(path, ui);
		if (!handled && ui.type === "focus" && typeof surface?.focus === "function") {
			const focusPath = resolveFocusPath(surface, reconciler, dispatch);
			const modal = focusPath.findLast((node) => {
				if (node?.kind !== "overlay") return false;
				const props = typeof node.props === "function" ? node.props() ?? {} : {};
				return props.modal === true && !props.hidden;
			});
			if (!modal || path.includes(modal)) surface.focus(field);
		}
	});
	onAfterInput?.();
	return { ok: true };
}
