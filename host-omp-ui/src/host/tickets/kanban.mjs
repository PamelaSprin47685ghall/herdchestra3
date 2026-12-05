// Kanban/Whiteboard tickets: command emission and in-memory Worker log queries
// over OMP's shared `pi.events` bus (zero `.kanban/` disk files).

import { emitKanbanCommand } from "../kanban-watcher.mjs";

export function createKanbanTickets({ pi, getServer, getObserver, fail } = {}) {
	return {
		async kanbanControlTicket({ action, cardId, reason } = {}) {
			try {
				const sent = emitKanbanCommand(pi, {
					action,
					...(cardId ? { cardId, workerId: cardId } : {}),
					...(reason ? { reason } : {}),
				});
				return sent ? { ok: true } : { ok: false, code: "unsupported" };
			} catch (error) {
				return fail("kanban-control", error);
			}
		},

		async readKanbanCardLogTicket({ clientId, requestId, cardId, tailLines = 200 } = {}) {
			try {
				emitKanbanCommand(pi, {
					action: "card_log",
					cardId,
					workerId: cardId,
					requestId,
					tailLines,
				});
				const entries = getObserver?.()?.readCachedLog?.(cardId, tailLines) ?? [];
				if (clientId) {
					getServer()?.sendToClient?.(clientId, {
						type: "kanban.card_log",
						requestId,
						cardId,
						entries,
					});
				}
				return { ok: true, value: entries };
			} catch (error) {
				return fail("kanban-card-log", error);
			}
		},
	};
}
