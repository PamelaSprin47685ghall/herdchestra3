// Composition root. It instantiates the station, adapter, fence, tickets and
// server, then binds them with mechanical wiring only. No business branching:
// everything a decision needs lives in a pure module or a ticket.
import { record } from "../host/diagnostics.mjs";
import { createKanbanObserver } from "../host/kanban-watcher.mjs";
import { createHostTickets } from "../host/tickets/host-tickets.mjs";
import { createUiBridge } from "../host/interaction-bridge.mjs";
import { mountTuiFence } from "../host/tickets/fence-ticket.mjs";
import { createSessionAdapter } from "../host/session-adapter.mjs";
import { createStartRuntimeTicket } from "../host/session-launch.mjs";
import { hydrateStation, sessionEnvelope, updateStationUsage } from "../host/session-snapshot.mjs";
import { ensureSurfaceWatcher } from "../host/surface-watcher.mjs";
import {
	createCaptureHub,
	installInteractiveModeCapture,
	loadTuiModules,
} from "../host/tui-fence.mjs";
import { createUiBridgeStation } from "../station/ui-bridge-station.mjs";
import { initialFence, isTuiSurface } from "../station/domain/fence-lifecycle.mjs";
import { wireCommands } from "./commands.mjs";
import { wireHooks } from "./hooks.mjs";
import { isMainSession } from "./policy.mjs";
import { bindStationDispatch, shutdownRuntime } from "./shutdown.mjs";
import { buildBridgeCapabilities } from "./tickets.mjs";

export { bindStationDispatch, shutdownRuntime };

const diagnostics = () => ({ record });

const startRuntime = createStartRuntimeTicket({ record });

function buildRuntimeRef({ ctx, pi, adapter, modules }) {
	return {
		ctx,
		pi,
		adapter,
		modules,
		captureHub: createCaptureHub(),
		capture: null,
		editorBinding: null,
		url: null,
		reason: "starting the local web surface",
		server: null,
		watcher: null,
		reconciler: null,
		disposed: false,
	};
}

export function wireUiExtension(pi, env = {}) {
	// Strictly per extension instance: in-process subagents load this module
	// too and must never overwrite, receive events from, or tear down the main
	// session's UI runtime.
	let runtime = null;

	function status() {
		if (runtime?.url) return { url: runtime.url, reason: null };
		return { url: null, reason: runtime?.reason ?? "no active main session" };
	}

	const clearIfCurrent = (target) => {
		if (runtime === target) runtime = null;
	};

	const onSessionStart = async (_event, ctx) => {
		try {
			if (!isMainSession(ctx)) {
				if (!runtime) runtime = { reason: "session is not a main session", url: null };
				return;
			}
			if (runtime?.station || runtime?.server) {
				await shutdownRuntime(runtime, { onClear: clearIfCurrent });
			}
			const isTui = isTuiSurface(ctx);
			const modules = isTui ? await loadTuiModules(pi) : null;

			const adapter = createSessionAdapter({ ctx, pi });
			const runtimeRef = buildRuntimeRef({ ctx, pi, adapter, modules });
			// The class patch is idempotent; each runtime reads its own hub, so a
			// session's fence state never changes because another session captured.
			if (modules?.InteractiveMode) {
				installInteractiveModeCapture({ InteractiveModeClass: modules.InteractiveMode });
			}
			if (isTui) runtimeRef.capture = runtimeRef.captureHub.getLastCapture();

			const station = createUiBridgeStation({
				cwd: ctx.cwd,
				// Bind to this session's ref, not the module-level current runtime:
				// during shutdown's bounded boot wait a new runtime may already be
				// installed, and this station's pending deltas must never reach it.
				capabilities: {
					dispatch: bindStationDispatch(runtimeRef),
					scheduleDelta: (flush) => setTimeout(flush, 16),
					cancelDelta: clearTimeout,
				},
			});
			const tickets = createHostTickets({
				adapter,
				pi,
				ctx,
				diagnostics: diagnostics(),
				getServer: () => runtimeRef.server,
				getEditor: () => runtimeRef.editorBinding,
				getObserver: () => runtimeRef.kanbanObserver,
				getSurfaceRuntime: () => ({
					reconciler: runtimeRef.reconciler,
					shell: runtimeRef.capture?.shell ?? null,
					surface: runtimeRef.capture?.surface ?? runtimeRef.capture?.shell?.surface ?? null,
					dispatch: runtimeRef.modules?.dispatch ?? null,
					reactive: runtimeRef.modules?.reactive ?? null,
					onAfterInput: () => runtimeRef.editorBinding?.refreshCompletion?.({ fresh: true }),
				}),
			});
			const bridge = createUiBridge({ station, getServer: () => runtimeRef.server });
			runtimeRef.station = station;
			runtimeRef.tickets = tickets;
			runtimeRef.bridge = bridge;
			runtimeRef.fence = initialFence(modules);
			station.onMetaUpdate?.({ fence: runtimeRef.fence });
			// Observe live whiteboard updates over pi.events and hydrate from the
			// official `.jsonl` session branch (`herdchestra3:state` custom entries).
			runtimeRef.kanbanObserver = createKanbanObserver({
				pi,
				getAdapter: () => runtimeRef.adapter,
				onBoard: (board) => station.onKanbanUpdate?.(board),
				onLog: ({ cardId, requestId, entries }) => {
					runtimeRef.server?.broadcast?.({
						type: "kanban.card_log",
						requestId,
						cardId,
						entries,
					});
				},
				record,
			});
			runtimeRef.capabilitiesDispatch = buildBridgeCapabilities({
				tickets,
				diagnostics: diagnostics(),
				onResult: (event, result) => station.reconcileTicketResult(event, result),
			}).dispatch;
			runtime = runtimeRef;
			runtimeRef.unsubscribeUsage = pi.events?.on?.("session:usage-changed", ({ sessionId }) => {
				if (runtime === runtimeRef && !runtimeRef.disposed && runtimeRef.adapter.sessionInfo().id === sessionId) {
					updateStationUsage(station, runtimeRef.adapter);
				}
			});
			if (isTui) mountTuiFence({
				ctx,
				modules,
				bridge,
				runtimeRef,
				station,
				record,
				isCurrent: () => runtime === runtimeRef,
				ensureSurfaceWatcher,
			});
			// Keep the boot promise so shutdown can wait for it. startRuntime has
			// its own error boundary, so a failure never escapes as a rejection.
			runtimeRef.bootPromise = startRuntime(runtimeRef, env, adapter, ctx);
		} catch (error) {
			record("session-start", error);
		}
	};

	const onSessionShutdown = (_event, ctx) => {
		if (isMainSession(ctx)) return shutdownRuntime(runtime, { onClear: clearIfCurrent });
	};

	const onSessionChange = (ctx) => {
		const current = runtime;
		if (!current?.adapter) return;
		const next = ctx ?? current.ctx;
		current.ctx = next;
		current.adapter = createSessionAdapter({ ctx: next, pi });
		// The observer re-resolves the canonical cwd on read; a session switch can
		// move the board root, so force a fresh disk read against the new tree.
		current.kanbanObserver?.refresh?.();
		void hydrateStation(current.station, current.adapter, next)
			.then(() => {
				if (runtime === current && !current.disposed) {
					current.server?.update?.(sessionEnvelope(current.adapter, next), current.station.snapshot());
				}
			})
			.catch((error) => record("refresh-sessions", error));
	};

	wireHooks({
		pi,
		getStation: () => runtime?.station,
		diagnostics: diagnostics(),
		onSessionStart,
		onSessionShutdown,
		onSessionChange,
		onUsageChange: (ctx) => {
			if (isMainSession(ctx) && runtime?.station && runtime?.adapter) updateStationUsage(runtime.station, runtime.adapter);
		},
	});
	wireCommands({
		pi,
		getStatus: status,
		getAdapter: () => runtime?.adapter,
		onSessionResult: (result) => {
			if (!result.ok) runtime?.station?.onNotify?.(`Session: ${result.code}`, "error");
		},
	});
}
