// Mechanical dispatch of a station event onto the host tickets.
//
// One event names at most one ticket and may mirror frames to every client.
// Everything that leaves this module is detached, so a rejected promise can
// never surface as an unhandled rejection inside omp's extension host. What an
// event *means* (which ticket, which mirror frames) lives in `plan.mjs`.

import { planEvent, ticketArgument } from "./plan.mjs";
import { ticketResultOutcomes } from "../station/domain/ticket-result.mjs";

export function detach(promise, onError) {
	const fail = (error) => {
		try {
			onError?.(error);
		} catch {
			// A diagnostic sink must not throw.
		}
	};
	try {
		Promise.resolve(promise).catch(fail);
	} catch (error) {
		fail(error);
	}
}

export function buildBridgeCapabilities({ tickets, diagnostics, onResult } = {}) {
	const record = (label, error) => diagnostics?.record?.(label, error);
	const broadcast = (label, frame) => detach(tickets?.broadcastFrameTicket?.(frame), (error) => record(label, error));

	const settle = (event, result) => {
		const { outcomes } = (onResult ?? ticketResultOutcomes)(event, result);
		for (const outcome of outcomes) {
			if (outcome.kind === "receipt") {
				detach(
					tickets?.sendClientFrameTicket?.({
						clientId: outcome.clientId,
						frame: { type: "command.result", requestId: outcome.requestId, ok: outcome.ok, code: outcome.code },
					}),
					(error) => record("receipt", error),
				);
			} else if (outcome.kind === "meta") {
				broadcast("broadcast:reported", { type: "meta.update", ...outcome.patch });
			} else if (outcome.kind === "toast") {
				broadcast("broadcast:ticket-error", { type: "toast", level: outcome.level, message: outcome.message });
			}
		}
	};

	const dispatch = (event) => {
		const { ticket: ticketName, broadcasts } = planEvent(event);
		for (const { label, frame } of broadcasts) broadcast(label, frame);
		if (!ticketName) return;
		const ticket = tickets?.[ticketName];
		if (typeof ticket !== "function") return;
		const fail = (error) => {
			record(`ticket:${event.type}`, error);
			settle(event, { ok: false, code: "failed" });
		};
		try {
			detach(Promise.resolve(ticket(ticketArgument(event))).then((result) => settle(event, result), fail), fail);
		} catch (error) {
			fail(error);
		}
	};

	return { dispatch };
}
