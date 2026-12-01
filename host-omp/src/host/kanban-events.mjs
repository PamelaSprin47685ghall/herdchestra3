// Orthogonal EventBus bridge for optional UI plugins (`host-omp-ui`).
//
// Zero imports between `host-omp` and `host-omp-ui`: both talk purely through
// OMP's shared `pi.events` bus plus `.kanban/` on disk.

import { record } from "./diagnostics.mjs";

export const KANBAN_BOARD_CHANNEL = "kanban:board";
export const KANBAN_COMMAND_CHANNEL = "kanban:command";

export function createKanbanEventBridge(pi, getStation) {
	let unsubscribe = null;

	function publish(snapshot) {
		try {
			pi?.events?.emit?.(KANBAN_BOARD_CHANNEL, snapshot);
		} catch (error) {
			record("kanban-events", error, { phase: "publish" });
		}
	}

	function attach() {
		if (unsubscribe || typeof pi?.events?.on !== "function") return;
		const handler = (cmd) => {
			try {
				const station = getStation?.();
				if (!station || !cmd || typeof cmd !== "object") return;
				if (cmd.action === "pause") station.onPauseToggle("soft", cmd.reason ?? "Paused from Web UI.");
				else if (cmd.action === "resume") station.onPauseToggle("resume");
				else if (cmd.action === "stop") station.onPauseToggle("hard", cmd.reason ?? "Stopped from Web UI.");
				else if (cmd.action === "cancel" && cmd.cardId) {
					station.executeCancel({ id: cmd.cardId, reason: cmd.reason ?? "Cancelled from Web UI." });
				} else if (cmd.action === "snapshot") {
					publish(station.snapshot());
				}
			} catch (error) {
				record("kanban-events", error, { phase: "command", action: cmd?.action });
			}
		};
		const maybeUnsub = pi.events.on(KANBAN_COMMAND_CHANNEL, handler);
		unsubscribe = typeof maybeUnsub === "function"
			? maybeUnsub
			: () => pi.events.off?.(KANBAN_COMMAND_CHANNEL, handler);
	}

	function detach() {
		try {
			unsubscribe?.();
		} catch {
			// Ignore teardown errors.
		}
		unsubscribe = null;
	}

	return Object.freeze({ publish, attach, detach });
}
