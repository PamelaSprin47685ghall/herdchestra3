// Reactive surface watcher for omp 19.3's `Surface` — host mechanics only.
//
// Constructs a dedicated `Reconciler(surface, "s:web", env, schedule)` without
// touching `NativeBackend.start()`, keeping the local terminal renderer intact
// while streaming exact TSP tuple diffs and JSON-safe overlay summaries to the
// web. What an incoming web event *means* lives in `./router.mjs`.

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

// Overlays are the only surface nodes the web draws as-is; their ids come from
// the reconciler's own wire ids, so two clients agree on them.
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

function nativeEnv({ shell }) {
	return {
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
}

export function attachSurfaceWatcher({ surface, shell, ReconcilerClass, onFrame, env } = {}) {
	if (!surface || typeof ReconcilerClass !== "function") return null;

	let disposed = false;
	let pendingTick = false;
	let sequence = 0;
	let lastOverlayKey = "";
	let reconciler = null;

	const tick = () => {
		if (disposed || !reconciler) return;
		try {
			const frame = reconciler.reconcile();
			const ops = Array.isArray(frame) ? frame : (frame?.ops ?? []);
			const overlays = summarizeLayerOverlays(surface, reconciler);
			const overlayKey = overlays.map((item) => `${item.id}:${item.kind}:${item.title ?? ""}`).join("|");
			if (ops.length > 0 || overlayKey !== lastOverlayKey) {
				lastOverlayKey = overlayKey;
				onFrame?.({ sf: "s:web", s: ++sequence, ops, overlays });
			}
		} catch {
			// A transient surface error must not tear down the terminal loop.
		}
	};

	// One microtask tick per scheduled frame, however many changes land.
	const schedule = () => {
		if (disposed || pendingTick) return;
		pendingTick = true;
		queueMicrotask(() => {
			pendingTick = false;
			if (!disposed) tick();
		});
	};

	reconciler = new ReconcilerClass(surface, "s:web", env ?? nativeEnv({ shell }), schedule);
	schedule();

	return {
		reconciler,
		tick,
		dispose() {
			if (disposed) return;
			disposed = true;
			reconciler?.dispose?.();
			reconciler = null;
		},
	};
}
