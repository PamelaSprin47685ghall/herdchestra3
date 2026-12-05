// Host tickets: the capability bag the station's dispatch reads.
//
// One cohesive group per file. This module only composes them and keeps the
// server tickets, which touch nothing but the injected server handle. Every
// ticket crosses at most one await boundary and answers with a discriminated
// result; failures are diagnosed and never thrown to the host.

import { createComposerTickets } from "./composer.mjs";
import { createKanbanTickets } from "./kanban.mjs";
import { createModelTickets } from "./model.mjs";
import { createSurfaceTickets } from "./surface.mjs";

function createServerTickets({ getServer, fail }) {
	return {
		async startServerTicket(start) {
			try {
				return { ok: true, value: await start?.() };
			} catch (error) {
				return fail("start-server", error);
			}
		},
		async stopServerTicket() {
			try {
				await getServer()?.close?.();
				return { ok: true };
			} catch (error) {
				return fail("stop-server", error);
			}
		},
		async broadcastFrameTicket(frame) {
			try {
				getServer()?.broadcast?.(frame);
				return { ok: true };
			} catch (error) {
				return fail("broadcast", error);
			}
		},
		async sendClientFrameTicket({ clientId, frame } = {}) {
			try {
				getServer()?.sendToClient?.(clientId, frame);
				return { ok: true };
			} catch (error) {
				return fail("send-client", error);
			}
		},
	};
}

export function createHostTickets({
	adapter,
	pi,
	ctx,
	diagnostics,
	getServer,
	getEditor,
	getObserver,
	getSurfaceRuntime,
	userAbort,
} = {}) {
	const fail = (domain, error) => {
		diagnostics?.record?.(domain, error);
		return { ok: false };
	};
	const shared = { pi, ctx, getEditor, getServer, getObserver, fail };
	return {
		...createServerTickets(shared),
		...createComposerTickets({ ...shared, userAbort }),
		...createModelTickets({ adapter, pi, ctx, fail }),
		...createSurfaceTickets({ getSurfaceRuntime, fail }),
		...createKanbanTickets(shared),
	};
}
