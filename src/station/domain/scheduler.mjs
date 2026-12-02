// Pure priority slot scheduler: QA (2) > DEVOPS (1).
//
// Draining `in-review` ahead of `todo` keeps WIP low and minimizes latency to
// terminal triage emission, preventing slot-pool inversion deadlocks (CSP D2).

import { cloneCard } from "./primitives.mjs";

export const STAGE_PRIORITY = Object.freeze({
	qa: 2,
	devops: 1,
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
 * @returns {Array<{ cardId: string, stage: "qa" | "devops", priority: number }>}
 */
export function selectDispatches(state, runningCardIds, ownerId = null) {
	if (state.enginePaused || state.globalPause) return [];
	const available = Math.max(0, state.limits.maxConcurrent - runningCardIds.size);
	if (available === 0) return [];

	const qaReady = [];
	const devopsReady = [];
	for (const card of state.cards) {
		if (card.ownerId && card.ownerId !== ownerId) continue;
		if (runningCardIds.has(card.id)) continue;
		if (card.column === "in-review") qaReady.push(card);
		else if (card.column === "todo") devopsReady.push(card);
	}
	qaReady.sort(fifoCompare);
	devopsReady.sort(fifoCompare);

	const chosen = [];
	for (const card of qaReady) {
		if (chosen.length >= available) break;
		chosen.push({ cardId: card.id, stage: "qa", priority: STAGE_PRIORITY.qa });
	}
	for (const card of devopsReady) {
		if (chosen.length >= available) break;
		chosen.push({ cardId: card.id, stage: "devops", priority: STAGE_PRIORITY.devops });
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
			column: pick.stage === "devops" ? "in-progress" : "in-review",
			epoch: nextEpoch,
			startedAt: pick.stage === "devops" ? (card.startedAt ?? now) : card.startedAt,
			updatedAt: now,
		};
		if (pick.stage === "devops") {
			delete nextCard.pendingResume;
			delete nextCard.pendingDevopsEdits;
		}
		launches.push({
			card: cloneCard(nextCard),
			stage: pick.stage,
			priority: pick.priority,
			epoch: nextEpoch,
			pendingResume: card.pendingResume,
			pendingDevopsEdits: card.pendingDevopsEdits,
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
