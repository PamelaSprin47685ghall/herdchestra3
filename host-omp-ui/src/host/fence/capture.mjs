// The TUI fence: capture the live `InteractiveMode` (shell, reactive surface,
// and built-in Composer) once, and decorate the host UI dialog/status methods.
//
// The capture *state* lives in explicit owners: `createCaptureHub()` creates one
// hub per runtime, the prototype patch publishes into every live hub, and each
// runtime reads only its own. `getLastCapture` is the process-wide fallback for
// callers that have no runtime yet (the extension entry).

const CAPTURE = Symbol.for("herd.omp.ui.interactiveModeCapture");
const DIALOG_OPTION_INDEX = {
	select: 2,
	confirm: 2,
	input: 2,
	editor: 2,
	askDialog: 1,
	formDialog: 1,
	approve: 1,
};
const ONE_WAY = ["notify", "setStatus", "setWidget", "setTitle", "setWorkingMessage"];

// Every live hub, so one prototype capture reaches each runtime's owner. A hub
// that has been disposed leaves the registry with its listeners. This is the
// process's one capture registry: the class patch is installed on a prototype
// shared by every runtime in the process, so fan-out has exactly one owner.
const captureRegistry = {
	hubs: new Set(),
	/** The fallback hub for callers that have no runtime of their own yet. */
	fallback: null,
	publish(value) {
		for (const hub of this.hubs) hub.publish(value);
	},
	add(hub) {
		this.hubs.add(hub);
		return hub;
	},
	remove(hub) {
		this.hubs.delete(hub);
	},
};

/** One owner for the capture reading and its listeners. */
export function createCaptureHub() {
	let lastCapture = null;
	let lastNotified = null;
	let disposed = false;
	const listeners = new Set();

	function publish(value) {
		if (disposed) return;
		lastCapture = value;
		const changed =
			lastNotified?.mode !== value?.mode ||
			lastNotified?.shell !== value?.shell ||
			lastNotified?.surface !== value?.surface ||
			lastNotified?.composer !== value?.composer;
		if (changed) {
			lastNotified = value;
			for (const listener of listeners) {
				try {
					listener(value);
				} catch {
					// A listener must not break the host lifecycle.
				}
			}
		}
	}

	const hub = {
		publish,
		getLastCapture: () => lastCapture,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose() {
			disposed = true;
			listeners.clear();
			captureRegistry.remove(hub);
		},
	};
	return captureRegistry.add(hub);
}

// The process-wide fallback for callers that have no runtime of their own (the
// extension entry installs the class patch before any runtime exists). A class
// patch outlives any one runtime, so this hub is never disposed: it keeps the
// last capture for opportunistic probing.
captureRegistry.fallback = createCaptureHub();

/** Publish a capture into every live hub. */
function publishCapture(value) {
	captureRegistry.publish(value);
	try {
		const state = value?.mode?.constructor?.prototype?.[CAPTURE];
		state?.callback?.(value);
	} catch {
		// An onCaptured hook must not break the host lifecycle either.
	}
}

export const getLastCapture = () => captureRegistry.fallback?.getLastCapture() ?? null;

function captureSnapshot(instance) {
	if (!instance || typeof instance !== "object") return null;
	const shell = instance.shell ?? null;
	const surface = instance.surface ?? shell?.surface ?? null;
	const composer = instance.composer ?? null;
	return { mode: instance, shell, surface, composer };
}

function findDescriptor(proto, key) {
	for (let cursor = proto; cursor && cursor !== Object.prototype; cursor = Object.getPrototypeOf(cursor)) {
		const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
		if (descriptor) return { owner: cursor, descriptor };
	}
	return null;
}

/**
 * Install the prototype capture wrapper once per class. The wrapper publishes
 * into every live hub, so each runtime owns its own reading while the class
 * patch stays a single idempotent installation.
 */
export function installInteractiveModeCapture({ InteractiveModeClass, onCaptured } = {}) {
	if (!InteractiveModeClass?.prototype) return { installed: false };
	const proto = InteractiveModeClass.prototype;
	let state = Object.hasOwn(proto, CAPTURE) ? proto[CAPTURE] : undefined;
	if (!state) {
		state = { callback: undefined };
		Object.defineProperty(proto, CAPTURE, { value: state, configurable: true });
		for (const method of ["initHooksAndCustomTools", "setWorkingMessage"]) {
			const original = proto[method];
			if (typeof original !== "function") continue;
			Object.defineProperty(proto, method, {
				configurable: true,
				writable: true,
				value: function (...args) {
					publishCapture(captureSnapshot(this));
					return original.apply(this, args);
				},
			});
		}
		const expanded = findDescriptor(proto, "toolOutputExpanded");
		if (expanded?.descriptor.configurable && typeof expanded.descriptor.get === "function") {
			const originalGet = expanded.descriptor.get;
			Object.defineProperty(proto, "toolOutputExpanded", {
				...expanded.descriptor,
				get() {
					const result = originalGet.call(this);
					publishCapture(captureSnapshot(this));
					return result;
				},
			});
		}
	}
	state.callback = onCaptured;
	return {
		installed: true,
		uninstall() {
			state.callback = undefined;
		},
	};
}

/**
 * Synchronously capture the live InteractiveMode bound to `ui` via the
 * side-effect-free `getToolsExpanded()` query, which reads
 * `InteractiveMode.prototype.toolOutputExpanded`.
 */
export function probeInteractiveMode(ui) {
	try {
		ui?.getToolsExpanded?.();
	} catch {
		// Probing is opportunistic; pre-captured instances remain available.
	}
	return getLastCapture();
}

const DIALOG_WRAPPER = Symbol.for("herd.omp.ui.dialogWrapper");
const ONE_WAY_WRAPPER = Symbol.for("herd.omp.ui.oneWayWrapper");

function combineSignal(...signals) {
	const present = signals.filter(Boolean);
	if (present.length === 0) return undefined;
	if (present.length === 1) return present[0];
	return AbortSignal.any(present);
}

/**
 * Race the TUI dialog against the web one. Only the loser is aborted: the
 * native caller gets an abort signal combined with the original one, while the
 * web request gets its own signal. Cancelling every pending interaction (as a
 * blanket `bridge.cancel()` would) breaks a second dialog that is merely
 * queued behind this one.
 */
function wrapDialog(name, optionIndex, native, bridge) {
	return async function herdDialog(...args) {
		if (!bridge?.hasClient?.()) return native.apply(this, args);
		const options = args[optionIndex];
		if (options?.signal?.aborted) return native.apply(this, args);
		const nativeAbort = new AbortController();
		const webAbort = new AbortController();
		const nativeArgs = args.slice();
		nativeArgs[optionIndex] = {
			...(options ?? {}),
			signal: combineSignal(options?.signal, nativeAbort.signal),
		};
		const nativePromise = Promise.resolve()
			.then(() => native.apply(this, nativeArgs))
			.then(
				(value) => ({ source: "native", ok: true, value }),
				(error) => ({ source: "native", ok: false, error }),
			);
		const webPromise = Promise.resolve()
			.then(() => bridge.request(name, args, { signal: combineSignal(options?.signal, webAbort.signal) }))
			.then(
				(value) => ({ source: "web", ok: true, value }),
				(error) => ({ source: "web", ok: false, error }),
			);
		const first = await Promise.race([nativePromise, webPromise]);
		if (first.ok) {
			if (first.source === "web") nativeAbort.abort();
			else webAbort.abort();
			return first.value;
		}
		const second = await (first.source === "web" ? nativePromise : webPromise);
		if (second.ok) {
			if (second.source === "web") nativeAbort.abort();
			else webAbort.abort();
			return second.value;
		}
		nativeAbort.abort();
		webAbort.abort();
		throw first.error ?? second.error;
	};
}

function unwrap(value, marker) {
	return value?.[marker] ?? value;
}

export function decorateUiContext({ ui, mode, isSubagent, bridge } = {}) {
	if (!ui || mode !== "tui" || isSubagent) return { installed: false };
	const installed = [];
	const restores = [];
	for (const [name, optionIndex] of Object.entries(DIALOG_OPTION_INDEX)) {
		const descriptor = Object.getOwnPropertyDescriptor(ui, name);
		if (!descriptor || typeof descriptor.value !== "function") continue;
		if (!descriptor.writable && !descriptor.configurable) continue;
		const native = unwrap(descriptor.value, DIALOG_WRAPPER);
		const wrapped = wrapDialog(name, optionIndex, native, bridge);
		Object.defineProperty(wrapped, DIALOG_WRAPPER, { value: native });
		Object.defineProperty(ui, name, { ...descriptor, value: wrapped });
		restores.push(() => {
			if (Object.getOwnPropertyDescriptor(ui, name)?.value === wrapped) {
				Object.defineProperty(ui, name, { ...descriptor, value: native });
			}
		});
		installed.push(name);
	}
	for (const name of ONE_WAY) {
		const descriptor = Object.getOwnPropertyDescriptor(ui, name);
		if (!descriptor || typeof descriptor.value !== "function") continue;
		if (!descriptor.writable && !descriptor.configurable) continue;
		const native = unwrap(descriptor.value, ONE_WAY_WRAPPER);
		const wrapped = function herdOneWay(...args) {
			const result = native.apply(this, args);
			try {
				bridge?.mirror?.(name, args);
			} catch {
				// Mirroring is best-effort.
			}
			return result;
		};
		Object.defineProperty(wrapped, ONE_WAY_WRAPPER, { value: native });
		Object.defineProperty(ui, name, { ...descriptor, value: wrapped });
		restores.push(() => {
			if (Object.getOwnPropertyDescriptor(ui, name)?.value === wrapped) {
				Object.defineProperty(ui, name, { ...descriptor, value: native });
			}
		});
		installed.push(name);
	}
	return {
		installed,
		ok: true,
		dispose() {
			for (const restore of restores) restore();
		},
	};
}
