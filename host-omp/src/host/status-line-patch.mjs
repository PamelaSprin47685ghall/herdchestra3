// OMP 19.4's native status segment can contain hook statuses without a hook row.
// Capture the mode belonging to this UI, never a process-global last instance.
export function bindStatusLine(ui, InteractiveMode) {
	const proto = InteractiveMode?.prototype;
	const descriptor = proto && Object.getOwnPropertyDescriptor(proto, "toolOutputExpanded");
	if (!descriptor?.configurable || typeof descriptor.get !== "function" || typeof ui?.getToolsExpanded !== "function") {
		throw new Error("OMP native status-line capture seam unavailable");
	}
	let mode;
	try {
		Object.defineProperty(proto, "toolOutputExpanded", { ...descriptor, get() { mode = this; return descriptor.get.call(this); } });
		ui.getToolsExpanded();
	} finally {
		Object.defineProperty(proto, "toolOutputExpanded", descriptor);
	}
	const status = mode?.statusLine;
	if (typeof status?.settings !== "function" || typeof status.previewSettings !== "function" || typeof status.setHookStatus !== "function") {
		throw new Error("OMP native status-line settings seam unavailable");
	}
	const original = status.previewSettings;
	let preview;
	const overlay = (settings) => {
		const left = settings.leftSegments;
		const right = settings.rightSegments;
		if (!Array.isArray(left) || !Array.isArray(right)) throw new Error("OMP native status-line segments unavailable");
		return {
			...settings,
			showHookStatus: false,
			leftSegments: [...left.filter((segment) => !["status", "tokens", "cost", "cache"].includes(segment)), "status"],
			rightSegments: right.filter((segment) => !["status", "tokens", "cost", "cache"].includes(segment)),
		};
	};
	const initial = overlay(status.settings());
	const wrappedPreview = function (next) {
		preview = next;
		if (next === undefined) original.call(this, undefined);
		return original.call(this, overlay({ ...status.settings(), ...next }));
	};
	status.previewSettings = wrappedPreview;
	try {
		original.call(status, initial);
	} catch (error) {
		status.previewSettings = original;
		throw error;
	}
	return {
		set(line) { status.setHookStatus("herd3-kanban", line || undefined); },
		dispose() {
			status.setHookStatus("herd3-kanban", undefined);
			if (status.previewSettings === wrappedPreview) status.previewSettings = original;
			original.call(status, preview);
		},
	};
}
