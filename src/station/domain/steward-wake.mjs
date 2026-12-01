// Steward 3-state wake machine (IDLE | WAKING | ACTIVE) + global active predicate.
//
// Proves CSP D8 (zero lost wakeups, zero empty-spin livelock) and CSP D9
// (headless/goal run-hold stays armed until Steward consumes the last triage
// with emit: [] and no active cards remain).

import { cloneTriageItem } from "./primitives.mjs";

export const STEWARD_STATES = Object.freeze(["IDLE", "WAKING", "ACTIVE"]);

export function hasActiveCards(state) {
	return state.cards.some(
		(card) => card.column === "todo" || card.column === "in-progress" || card.column === "in-review",
	);
}

/**
 * Global active predicate A:
 *   |triage| + |todo| + |in-progress| + |in-review| > 0
 */
export function isBoardActive(state) {
	return state.triage.length > 0 || hasActiveCards(state);
}

export function hasUnpresentedTriage(state) {
	return state.triage.some((item) => !item.presented);
}

/**
 * Whether headless/print/goal mode should keep its silent run-hold armed.
 * Releases immediately on globalPause, awaitingUser, quiescence, or once
 * unattended nudges are exhausted with no cards left to run.
 */
export function shouldHoldRun(state, { interactive = false, runningCount = 0 } = {}) {
	if (state.globalPause) return false;
	if (state.steward.awaitingUser) return false;
	if (!isBoardActive(state)) return false;
	if (
		!interactive &&
		runningCount === 0 &&
		!hasActiveCards(state) &&
		!hasUnpresentedTriage(state) &&
		state.steward.state === "IDLE" &&
		state.steward.wakeNudgeStreak >= state.limits.maxNudges
	) {
		return false;
	}
	return true;
}

/**
 * Plan a wake transition after new unpresented triage items land.
 * Only transitions IDLE -> WAKING; when Steward is ACTIVE or already WAKING,
 * those items stay unpresented and are picked up atomically by `claimUnpresentedBatch`
 * or `reconcileStewardEnd` (zero lost wakeups).
 */
export function planWakeForUnpresented(state) {
	if (state.globalPause) return { wake: false, wakeEpoch: state.steward.wakeEpoch, nextState: state };
	if (!hasUnpresentedTriage(state)) {
		return { wake: false, wakeEpoch: state.steward.wakeEpoch, nextState: state };
	}
	if (state.steward.state !== "IDLE") {
		if (!state.steward.awaitingUser) {
			return { wake: false, wakeEpoch: state.steward.wakeEpoch, nextState: state };
		}
		return {
			wake: false,
			wakeEpoch: state.steward.wakeEpoch,
			nextState: {
				...state,
				steward: { ...state.steward, awaitingUser: false },
			},
		};
	}
	const wakeEpoch = state.steward.wakeEpoch + 1;
	return {
		wake: true,
		nudge: false,
		wakeEpoch,
		nextState: {
			...state,
			steward: {
				...state.steward,
				state: "WAKING",
				awaitingUser: false,
				wakeEpoch,
			},
		},
	};
}

/**
 * Atomically claim every currently unpresented triage item for the active wake.
 */
export function claimUnpresentedBatch(state, wakeEpoch) {
	if (state.globalPause) return { ok: false, items: [], itemIds: [], nextState: state };
	if (state.steward.state !== "WAKING" || state.steward.wakeEpoch !== wakeEpoch) {
		return { ok: false, items: [], itemIds: [], nextState: state };
	}
	const claimed = [];
	const itemIds = [];
	const nextTriage = state.triage.map((item) => {
		if (item.presented) return item;
		const nextItem = { ...item, presented: true };
		claimed.push(cloneTriageItem(nextItem));
		itemIds.push(item.id);
		return nextItem;
	});
	if (claimed.length === 0) {
		return {
			ok: false,
			items: [],
			itemIds: [],
			nextState: {
				...state,
				steward: { ...state.steward, state: "IDLE" },
			},
		};
	}
	return {
		ok: true,
		items: claimed,
		itemIds,
		nextState: {
			...state,
			revision: state.revision + 1,
			triage: nextTriage,
		},
	};
}

/**
 * Roll back claimed items when the host refused or failed to wake Steward,
 * so no triage item is silently lost.
 */
export function reconcileWakeFailure(state, wakeEpoch, itemIds = []) {
	if (state.steward.wakeEpoch !== wakeEpoch) return state;
	const idSet = new Set(itemIds);
	const nextTriage = idSet.size > 0
		? state.triage.map((item) => (idSet.has(item.id) ? { ...item, presented: false } : item))
		: state.triage;
	return {
		...state,
		revision: idSet.size > 0 ? state.revision + 1 : state.revision,
		triage: nextTriage,
		steward: {
			...state.steward,
			state: state.steward.state === "WAKING" ? "IDLE" : state.steward.state,
		},
	};
}

export function markStewardActive(state) {
	if (state.steward.state === "ACTIVE" && !state.steward.awaitingUser) return state;
	return {
		...state,
		steward: {
			...state.steward,
			state: "ACTIVE",
			awaitingUser: false,
		},
	};
}

/**
 * Atomic end-of-Steward-turn transition.
 *
 * 1. If any unpresented triage item arrived during the turn, immediately
 *    transition IDLE -> WAKING (zero lost wakeups).
 * 2. Else if presented items remain unconsumed:
 *    - If Steward asked the user -> set awaitingUser = true and stay IDLE.
 *    - Else if unattended (!interactive) and wakeNudgeStreak < maxNudges ->
 *      increment streak, mark remaining items unpresented, and wake once.
 *    - Else stay IDLE (bounded nudge prevents empty-spin livelock).
 */
export function reconcileStewardEnd(state, { askedUser = false, interactive = true } = {}) {
	const idleSteward = {
		...state.steward,
		state: "IDLE",
	};

	if (!state.globalPause && hasUnpresentedTriage(state)) {
		const wakeEpoch = idleSteward.wakeEpoch + 1;
		return {
			wake: true,
			nudge: false,
			wakeEpoch,
			nextState: {
				...state,
				steward: {
					...idleSteward,
					state: "WAKING",
					awaitingUser: false,
					wakeNudgeStreak: 0,
					wakeEpoch,
				},
			},
		};
	}

	if (state.triage.length > 0) {
		if (askedUser) {
			return {
				wake: false,
				nudge: false,
				wakeEpoch: idleSteward.wakeEpoch,
				nextState: {
					...state,
					steward: {
						...idleSteward,
						awaitingUser: true,
					},
				},
			};
		}
		if (!interactive && !state.globalPause && idleSteward.wakeNudgeStreak < state.limits.maxNudges) {
			const wakeEpoch = idleSteward.wakeEpoch + 1;
			const nextTriage = state.triage.map((item) => ({ ...item, presented: false }));
			return {
				wake: true,
				nudge: true,
				wakeEpoch,
				nextState: {
					...state,
					revision: state.revision + 1,
					triage: nextTriage,
					steward: {
						...idleSteward,
						state: "WAKING",
						awaitingUser: false,
						wakeNudgeStreak: idleSteward.wakeNudgeStreak + 1,
						wakeEpoch,
					},
				},
			};
		}
	}

	return {
		wake: false,
		nudge: false,
		wakeEpoch: idleSteward.wakeEpoch,
		nextState: {
			...state,
			steward: idleSteward,
		},
	};
}
