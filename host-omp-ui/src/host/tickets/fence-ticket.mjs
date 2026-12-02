// The TUI fence ticket: install InteractiveMode capture, bind the built-in
// Composer bridge, decorate ctx.ui dialogs, and start the reactive surface
// watcher for one interactive TUI session.

import { applyCapture } from "../../station/domain/fence-lifecycle.mjs";
import {
	bindComposerBridge,
	decorateUiContext,
	installInteractiveModeCapture,
	probeInteractiveMode,
} from "../tui-fence.mjs";

function noteFenceError(runtimeRef, record, domain, error) {
	runtimeRef.fence?.moduleErrors.push(error instanceof Error ? error.message : String(error));
	record?.(domain, error);
}

export function mountTuiFence({
	ctx,
	modules,
	bridge,
	runtimeRef,
	station,
	record,
	isCurrent,
	ensureSurfaceWatcher,
}) {
	// Every capture reading this runtime produces lands in its own hub, so a
	// session's fence state never changes because another session captured.
	const hub = runtimeRef.captureHub;

	const adoptCapture = (capture) => {
		if (!capture || !isCurrent() || runtimeRef.disposed) return;
		runtimeRef.capture = capture;
		if (capture.composer) {
			if (runtimeRef.editorBinding?.composer === capture.composer) {
				runtimeRef.editorBinding.setBridge(runtimeRef.bridge);
			} else {
				runtimeRef.editorBinding?.dispose?.();
				runtimeRef.editorBinding = bindComposerBridge({
					composer: capture.composer,
					bridge: runtimeRef.bridge,
					reactive: modules?.reactive,
					dispatch: modules?.dispatch,
				});
			}
		}
		applyCapture(runtimeRef.fence, capture, {
			editorBound: Boolean(runtimeRef.editorBinding),
		});
		runtimeRef.station?.reconcileFenceMeta?.({ fence: runtimeRef.fence });
		void ensureSurfaceWatcher(runtimeRef)
			.then(() => {
				if (!isCurrent() || runtimeRef.disposed || !runtimeRef.fence) return;
				runtimeRef.fence.surfaceWatcherActive = Boolean(runtimeRef.watcher);
				runtimeRef.station?.reconcileFenceMeta?.({ fence: runtimeRef.fence });
			})
			.catch((error) => record?.("capture-watcher", error));
	};

	if (modules?.InteractiveMode) {
		try {
			installInteractiveModeCapture({ InteractiveModeClass: modules.InteractiveMode });
		} catch (error) {
			noteFenceError(runtimeRef, record, "mode-capture", error);
		}
	}

	runtimeRef.unsubscribeCapture = hub.subscribe((capture) => adoptCapture(capture));

	try {
		const decorated = decorateUiContext({ ui: ctx.ui, mode: ctx.mode, isSubagent: false, bridge });
		runtimeRef.uiDecoration = decorated;
		runtimeRef.fence.uiDecorated = Boolean(decorated?.ok);
	} catch (error) {
		noteFenceError(runtimeRef, record, "decorate-ui", error);
	}

	try {
		const captured = probeInteractiveMode(ctx.ui);
		if (captured) adoptCapture(captured);
	} catch (error) {
		noteFenceError(runtimeRef, record, "probe-mode", error);
	}

	station.reconcileFenceMeta?.({ fence: runtimeRef.fence });
}
