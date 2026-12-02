// Surface watcher attachment. Loads the TUI modules on demand, reads the
// runtime's own capture, and skips when a shutdown or an earlier attach won.
// The watcher mechanics live in `fence/surface.mjs`.

import { attachSurfaceWatcher, loadTuiModules } from "./tui-fence.mjs";

export async function ensureSurfaceWatcher(runtimeRef) {
	if (!runtimeRef || runtimeRef.disposed || runtimeRef.watcher) return;
	const capture = runtimeRef.capture ?? runtimeRef.captureHub?.getLastCapture?.() ?? null;
	const surface = capture?.surface ?? capture?.shell?.surface ?? null;
	if (!surface) return;
	const modules = runtimeRef.modules ?? (await loadTuiModules(runtimeRef.pi));
	// Loading modules yields: shutdown or another capture may have won meanwhile.
	if (runtimeRef.disposed || runtimeRef.watcher) return;
	runtimeRef.modules = modules;
	if (typeof modules?.Reconciler !== "function") return;
	const watcher = attachSurfaceWatcher({
		surface,
		shell: capture?.shell ?? null,
		ReconcilerClass: modules.Reconciler,
		onFrame: (frame) => runtimeRef.station.onSurfaceFrame?.(frame),
	});
	if (!watcher) return;
	runtimeRef.reconciler = watcher.reconciler;
	runtimeRef.watcher = watcher;
	if (runtimeRef.fence) {
		runtimeRef.fence.surfaceWatcherActive = true;
		runtimeRef.station?.onMetaUpdate?.({ fence: runtimeRef.fence });
	}
}
