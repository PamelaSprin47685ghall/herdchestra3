// Orthogonal EventBus bridge for optional UI plugins (`host-omp-ui`).
//
// Zero imports between `host-omp` and `host-omp-ui`, and zero `.kanban/` disk
// files: both communicate over OMP's shared `pi.events` bus, including bounded
// in-memory Worker execution logs (`W-xxx`).

import { boardCommandDecision } from "../domain/board-command.mjs";
import { record } from "./diagnostics.mjs";

export const KANBAN_BOARD_CHANNEL = "kanban:board";
export const KANBAN_COMMAND_CHANNEL = "kanban:command";
export const KANBAN_LOG_CHANNEL = "kanban:log";

const MAX_LOG_ENTRIES_PER_WORKER = 250;

export function createKanbanEventBridge(pi, getStation) {
	let unsubscribe = null;
	const logsByWorker = new Map();

	function publish(snapshot) {
		try {
			pi?.events?.emit?.(KANBAN_BOARD_CHANNEL, snapshot);
		} catch (error) {
			record("kanban-events", error, { phase: "publish" });
		}
	}

	function recordWorkerLog({ workerId, entry }) {
		if (!workerId || !entry) return;
		let list = logsByWorker.get(workerId);
		if (!list) {
			list = [];
			logsByWorker.set(workerId, list);
		}
		list.push(entry);
		if (list.length > MAX_LOG_ENTRIES_PER_WORKER) {
			list.splice(0, list.length - MAX_LOG_ENTRIES_PER_WORKER);
		}
		try {
			pi?.events?.emit?.(KANBAN_LOG_CHANNEL, { workerId, cardId: workerId, entries: list.slice() });
		} catch (error) {
			record("kanban-events", error, { phase: "log" });
		}
	}

	function readLogs(workerId, tailLines = 200) {
		const list = logsByWorker.get(workerId) ?? [];
		return tailLines > 0 && list.length > tailLines ? list.slice(-tailLines) : list.slice();
	}

	function attach() {
		if (unsubscribe || typeof pi?.events?.on !== "function") return;
		const handler = (cmd) => {
			try {
				if (cmd?.action === "card_log" || cmd?.action === "worker_log") {
					const id = cmd.workerId ?? cmd.cardId;
					if (id) {
						pi?.events?.emit?.(KANBAN_LOG_CHANNEL, {
							workerId: id,
							cardId: id,
							requestId: cmd.requestId,
							entries: readLogs(id, cmd.tailLines ?? 200),
						});
					}
					return;
				}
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
		unsubscribe =
			typeof maybeUnsub === "function"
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

	return Object.freeze({ publish, recordWorkerLog, readLogs, attach, detach });
}
