// Orthogonal EventBus bridge for optional UI plugins (`host-omp-ui`).
//
// Zero imports between `host-omp` and `host-omp-ui`: both talk purely through
// OMP's shared `pi.events` bus plus `.kanban/` on disk.

import { boardCommandDecision } from "../domain/board-command.mjs";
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
				const decision = boardCommandDecision(cmd);
				if (!station || !decision) return;
				const result = station[decision.method](...decision.args);
				if (decision.method === "snapshot") publish(result);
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
