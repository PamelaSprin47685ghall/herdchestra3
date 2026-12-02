// Kanban tickets: command emission over the shared event bus and card-log
// reads from disk. Both are orthogonal to `host-omp`/core: one uses the public
// `pi.events` channel, the other reads `.kanban/` files.

import { emitKanbanCommand, readKanbanCardLogFile } from "../kanban-watcher.mjs";

export function createKanbanTickets({ pi, ctx, getServer, fail } = {}) {
	return {
		async kanbanControlTicket({ action, cardId, reason } = {}) {
			try {
				const sent = emitKanbanCommand(pi, {
					action,
					...(cardId ? { cardId } : {}),
					...(reason ? { reason } : {}),
				});
				return sent ? { ok: true } : { ok: false, code: "unsupported" };
			} catch (error) {
				return fail("kanban-control", error);
			}
		},

		async readKanbanCardLogTicket({ clientId, requestId, cardId, tailLines = 200 } = {}) {
			try {
				const entries = await readKanbanCardLogFile(ctx?.cwd, cardId, { tailLines });
				if (clientId) {
					getServer()?.sendToClient?.(clientId, { type: "kanban.card_log", requestId, cardId, entries });
				}
				return { ok: true, value: entries };
			} catch (error) {
				return fail("kanban-card-log", error);
			}
		},
	};
}
