// The TUI fence for omp 19.3+.
//
// Captures the live `InteractiveMode` (`shell`, reactive `Surface`, and built-in
// `Composer`), binds bidirectional draft/completion mirroring, decorates `ctx.ui`
// dialogs for Web ↔ TUI races, and drives a standalone `Reconciler` over the
// reactive surface. Every host import below stays a string literal so omp's
// extension loader rewrites it in both source and compiled-binary modes.
export {
	createCaptureHub,
	getLastCapture,
	installInteractiveModeCapture,
	probeInteractiveMode,
	decorateUiContext,
} from "./fence/capture.mjs";
export {
	bindComposerBridge,
	extractCompletionState,
} from "./fence/editor.mjs";
export {
	attachSurfaceWatcher,
} from "./fence/surface.mjs";
export {
	routeSurfaceEvent,
} from "./fence/watcher.mjs";

function hostNamespace(pi) {
	try {
		return pi?.pi ?? null;
	} catch {
		return null;
	}
}

async function loadLiteral(specifier, importer, errors) {
	try {
		return await importer();
	} catch (error) {
		errors.push(`${specifier}: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
}

/**
 * Resolve omp 19.3's InteractiveMode and reactive pi-tui primitives.
 */
export async function loadTuiModules(pi) {
	const errors = [];
	const injected = hostNamespace(pi);

	const [
		codingAgent,
		tuiRoot,
		reconcileMod,
		dispatchMod,
		decoderMod,
		widgetsMod,
	] = await Promise.all([
		typeof injected?.InteractiveMode === "function"
			? Promise.resolve(injected)
			: loadLiteral("@oh-my-pi/pi-coding-agent", () => import("@oh-my-pi/pi-coding-agent"), errors),
		injected?.reactive
			? Promise.resolve(injected.reactive)
			: loadLiteral("@oh-my-pi/pi-tui", () => import("@oh-my-pi/pi-tui"), errors),
		typeof injected?.Reconciler === "function"
			? Promise.resolve(injected)
			: loadLiteral("@oh-my-pi/pi-tui/native/reconcile", () => import("@oh-my-pi/pi-tui/native/reconcile"), errors),
		injected?.dispatch
			? Promise.resolve(injected.dispatch)
			: loadLiteral("@oh-my-pi/pi-tui/dispatch", () => import("@oh-my-pi/pi-tui/dispatch"), errors),
		injected?.dispatch?.decodeInput
			? Promise.resolve(injected.dispatch)
			: loadLiteral("@oh-my-pi/pi-tui/driver/input/decoder", () => import("@oh-my-pi/pi-tui/driver/input/decoder"), errors),
		injected?.dispatch?.widgetFor
			? Promise.resolve(injected.dispatch)
			: loadLiteral("@oh-my-pi/pi-tui/term/widgets", () => import("@oh-my-pi/pi-tui/term/widgets"), errors),
	]);

	const InteractiveMode = codingAgent?.InteractiveMode ?? null;
	const Reconciler = reconcileMod?.Reconciler ?? null;
	const reactive = tuiRoot
		? {
				batch: tuiRoot.batch,
				createRoot: tuiRoot.createRoot,
				effect: tuiRoot.effect,
				untrack: tuiRoot.untrack,
			}
		: null;
	const dispatch =
		dispatchMod || decoderMod || widgetsMod
			? {
					bubbleEvent: dispatchMod?.bubbleEvent,
					bubbleKey: dispatchMod?.bubbleKey,
					bubblePaste: dispatchMod?.bubblePaste,
					keypathOf: dispatchMod?.keypathOf,
					pathTo: dispatchMod?.pathTo,
					decodeInput: decoderMod?.decodeInput,
					widgetContext: widgetsMod?.widgetContext,
					widgetFor: widgetsMod?.widgetFor,
				}
			: null;

	return { InteractiveMode, Reconciler, reactive, dispatch, errors };
}
