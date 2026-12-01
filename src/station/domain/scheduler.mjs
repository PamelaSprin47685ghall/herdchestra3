// Pure priority slot scheduler: VERIFY (2) > EXECUTE (1).
//
// Draining `in-review` ahead of `todo` keeps WIP low and minimizes latency to
// terminal triage emission, preventing slot-pool inversion deadlocks (CSP D2).

import { cloneCard } from "./primitives.mjs";

export const STAGE_PRIORITY = Object.freeze({
	verify: 2,
	execute: 1,
});

function fifoCompare(left, right) {
	if (left.updatedAt !== right.updatedAt) return left.updatedAt - right.updatedAt;
	if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Select the next cards to launch into available concurrency slots.
 *
 * @param {object} state Board state.
 * @param {Set<string>} runningCardIds Card IDs currently occupying a live slot.
 * @returns {Array<{ cardId: string, stage: "verify" | "execute", priority: number }>}
 */
export function selectDispatches(state, runningCardIds) {
	if (state.enginePaused || state.globalPause) return [];
	const available = Math.max(0, state.limits.maxConcurrent - runningCardIds.size);
	if (available === 0) return [];

	const verifyReady = [];
	const executeReady = [];
	for (const card of state.cards) {
		if (runningCardIds.has(card.id)) continue;
		if (card.column === "in-review") verifyReady.push(card);
		else if (card.column === "todo") executeReady.push(card);
	}
	verifyReady.sort(fifoCompare);
	executeReady.sort(fifoCompare);

	const chosen = [];
	for (const card of verifyReady) {
		if (chosen.length >= available) break;
		chosen.push({ cardId: card.id, stage: "verify", priority: STAGE_PRIORITY.verify });
	}
	for (const card of executeReady) {
		if (chosen.length >= available) break;
		chosen.push({ cardId: card.id, stage: "execute", priority: STAGE_PRIORITY.execute });
	}
	return chosen;
}

/**
 * Commit selected dispatches into the next board state.
 *
 * Bumps each selected card's `epoch` so every prior/cancelled run is fenced,
 * moves `todo` -> `in-progress`, and returns immutable launch specs for
 * tail-dispatching `cardTicket`.
 */
export function commitDispatches(state, dispatches, now = Date.now()) {
	if (!Array.isArray(dispatches) || dispatches.length === 0) {
		return { nextState: state, launches: [] };
	}
	const byId = new Map(dispatches.map((entry) => [entry.cardId, entry]));
	const launches = [];
	const nextCards = state.cards.map((card) => {
		const pick = byId.get(card.id);
		if (!pick) return card;
		const nextEpoch = card.epoch + 1;
		const nextCard = {
			...card,
			column: pick.stage === "execute" ? "in-progress" : "in-review",
			epoch: nextEpoch,
			startedAt: pick.stage === "execute" ? (card.startedAt ?? now) : card.startedAt,
			updatedAt: now,
		};
		launches.push({
			card: cloneCard(nextCard),
			stage: pick.stage,
			priority: pick.priority,
			epoch: nextEpoch,
		});
		return nextCard;
	});
	// Preserve priority order from `dispatches`.
	const order = new Map(dispatches.map((d, i) => [d.cardId, i]));
	launches.sort((a, b) => (order.get(a.card.id) ?? 0) - (order.get(b.card.id) ?? 0));

	return {
		nextState: {
			...state,
			revision: state.revision + 1,
			cards: nextCards,
		},
		launches,
	};
}
