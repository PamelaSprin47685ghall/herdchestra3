// Pure event plan: which ticket a station dispatch event names, and which
// frames it mirrors. No promise, no ticket call, no diagnostics — the wiring
// reads this and does the detaching.

import { DRAFT_FRAME, SERVER_FRAMES, toServerFrame } from "../station/domain/protocol-codec.mjs";

// A web draft has two effects and therefore one row: the editor write, and the
// mirror frame every other client sees (named in the codec).
export const DRAFT_EVENT = "syncEditorDraft";

const TICKET_BY_EVENT = {
	[DRAFT_EVENT]: "syncEditorDraftTicket",
	submitComposer: "submitComposerTicket",
	abort: "abortSessionTicket",
	setModel: "setModelTicket",
	setThinking: "setThinkingTicket",
	setMode: "setModeTicket",
	surfaceEvent: "routeSurfaceEventTicket",
	surfaceKeys: "injectSurfaceKeysTicket",
	resolvePlanReview: "resolvePlanReviewTicket",
	broadcastFrame: "broadcastFrameTicket",
	sendClientFrame: "sendClientFrameTicket",
	refreshSessions: "refreshSessionsTicket",
	startServer: "startServerTicket",
	stopServer: "stopServerTicket",
	kanbanControl: "kanbanControlTicket",
	readKanbanCardLog: "readKanbanCardLogTicket",
};

/**
 * Plan one dispatch.
 *
 * @param {{ type?: string, payload?: object }} event
 * @returns {{ ticket: string | null, broadcasts: Array<{ label: string, frame: object }> }}
 */
export function planEvent(event) {
	if (!event || typeof event.type !== "string") return { ticket: null, broadcasts: [] };
	const broadcasts = [];
	if (event.type === DRAFT_EVENT) {
		broadcasts.push({ label: `broadcast:${DRAFT_FRAME}`, frame: { type: DRAFT_FRAME, ...event.payload } });
	}
	if (SERVER_FRAMES.has(event.type)) {
		broadcasts.push({ label: `broadcast:${event.type}`, frame: toServerFrame(event) });
	}
	const ticket = TICKET_BY_EVENT[event.type] ?? null;
	return { ticket, broadcasts };
}

/** The payload a ticket receives: the envelope's payload, or the frame itself. */
export function ticketArgument(event) {
	return event.payload ?? event;
}
