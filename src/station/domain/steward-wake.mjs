// Steward 3-state wake machine (IDLE | WAKING | ACTIVE) for Herdchestra 3.
//
// Wake sources:
//   1. Unpresented Worker Assumptions (`A-xxx` where `!a.presented`).
//   2. Newly ready frontier Todo IDs (`T-xxx` entering Ready(state) not yet pushed).
//   3. End-of-turn nudges when Steward leaves a user Fact (`F-xxx`) uncovered
//      or leaves unacknowledged Assumptions / ready Todos in unattended mode.

import { computeFactCoverage } from "./fact-coverage.mjs";
import { cloneAssumption, isSelfWorker } from "./primitives.mjs";
import { computeReadyFrontier } from "./todo-dag.mjs";

export const STEWARD_STATES = Object.freeze(["IDLE", "WAKING", "ACTIVE"]);

export function uncoveredFactsOf(state) {
	const out = [];
	for (const fact of state.facts) {
		const cov = computeFactCoverage(fact, state.todos);
		if (!cov.covered) out.push({ fact, coverage: cov });
	}
	return out;
}

export function hasActiveWorkers(state) {
	return state.workers.some((w) => w.status === "queued" || w.status === "running");
}

export function hasActiveSubagentWorkers(state) {
	return state.workers.some((w) => !isSelfWorker(w) && (w.status === "queued" || w.status === "running"));
}

function pendingSelfDispatchedTodoIds(state) {
	const pendingSet = new Set(state.todos.filter((t) => t.status === "pending").map((t) => t.id));
	const ids = [];
	for (const w of state.workers) {
		if (!isSelfWorker(w) || (w.status !== "running" && w.status !== "queued")) continue;
		for (const id of w.todos) {
			if (pendingSet.has(id) && !ids.includes(id)) ids.push(id);
		}
	}
	return ids;
}

export function hasPendingTodos(state) {
	return state.todos.some((t) => t.status === "pending");
}

export function hasUnackedAssumptions(state) {
	return state.assumptions.some((a) => !a.ack);
}

export function hasUnpresentedAssumptions(state) {
	return state.assumptions.some((a) => !a.presented);
}

/**
 * Global active predicate:
 *   uncovered Facts OR pending Todos OR unacked Assumptions OR active Workers.
 */
export function isBoardActive(state) {
	return (
		uncoveredFactsOf(state).length > 0 ||
		hasPendingTodos(state) ||
		hasUnackedAssumptions(state) ||
		hasActiveWorkers(state)
	);
}

export function shouldHoldRun(state, { interactive = false, runningCount = 0 } = {}) {
	if (state.globalPause) return false;
	if (state.steward.awaitingUser) return false;
	if (!isBoardActive(state)) return false;
	if (
		!interactive &&
		runningCount === 0 &&
		!hasActiveSubagentWorkers(state) &&
		!hasUnpresentedAssumptions(state) &&
		state.steward.state === "IDLE" &&
		state.steward.wakeNudgeStreak >= state.limits.maxNudges
	) {
		return false;
	}
	return true;
}

export function computeUndeliveredFrontier(state, deliveredSet) {
	const currentReady = computeReadyFrontier(state);
	const currentSet = new Set(currentReady);
	// Prune items that left the ready frontier so re-entry fires a new delta.
	for (const id of [...deliveredSet]) {
		if (!currentSet.has(id)) deliveredSet.delete(id);
	}
	return currentReady.filter((id) => !deliveredSet.has(id));
}

export function planWakeForSignals(state, { hasNewFrontier = false } = {}) {
	if (state.globalPause) return { wake: false, wakeEpoch: state.steward.wakeEpoch, nextState: state };
	if (!hasUnpresentedAssumptions(state) && !hasNewFrontier) {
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

export function claimWakeSignals(state, wakeEpoch, deliveredSet, { nudge = false } = {}) {
	if (state.globalPause || state.steward.state !== "WAKING" || state.steward.wakeEpoch !== wakeEpoch) {
		return { ok: false, assumptions: [], assumptionIds: [], frontierIds: [], uncovered: [], nextState: state };
	}

	const assumptions = [];
	const assumptionIds = [];
	const nextAssumptions = state.assumptions.map((item) => {
		if (item.presented) return item;
		const updated = { ...item, presented: true };
		assumptions.push(cloneAssumption(updated));
		assumptionIds.push(item.id);
		return updated;
	});

	const frontierIds = computeUndeliveredFrontier(state, deliveredSet);
	for (const id of frontierIds) deliveredSet.add(id);

	const uncovered = nudge ? uncoveredFactsOf(state) : [];
	const unackedForNudge =
		nudge && assumptions.length === 0
			? nextAssumptions.filter((a) => !a.ack).map(cloneAssumption)
			: [];
	const allAssumptions = assumptions.length > 0 ? assumptions : unackedForNudge;
	const readyForNudge =
		nudge &&
		frontierIds.length === 0 &&
		uncovered.length === 0 &&
		allAssumptions.length === 0 &&
		!hasActiveSubagentWorkers(state)
			? [...new Set([...computeReadyFrontier(state), ...pendingSelfDispatchedTodoIds(state)])]
			: [];
	const allFrontierIds = frontierIds.length > 0 ? frontierIds : readyForNudge;

	if (allAssumptions.length === 0 && allFrontierIds.length === 0 && uncovered.length === 0) {
		return {
			ok: false,
			assumptions: [],
			assumptionIds: [],
			frontierIds: [],
			uncovered: [],
			nextState: {
				...state,
				steward: { ...state.steward, state: "IDLE" },
			},
		};
	}

	return {
		ok: true,
		assumptions: allAssumptions,
		assumptionIds,
		frontierIds: allFrontierIds,
		uncovered,
		nextState: {
			...state,
			revision: assumptionIds.length > 0 ? state.revision + 1 : state.revision,
			assumptions: assumptionIds.length > 0 ? nextAssumptions : state.assumptions,
		},
	};
}

export function reconcileWakeFailure(state, wakeEpoch, { assumptionIds = [], frontierIds = [] } = {}, deliveredSet = null) {
	if (state.steward.wakeEpoch !== wakeEpoch) return state;
	if (deliveredSet) {
		for (const id of frontierIds) deliveredSet.delete(id);
	}
	const idSet = new Set(assumptionIds);
	const nextAssumptions =
		idSet.size > 0
			? state.assumptions.map((item) => (idSet.has(item.id) ? { ...item, presented: false } : item))
			: state.assumptions;
	return {
		...state,
		revision: idSet.size > 0 ? state.revision + 1 : state.revision,
		assumptions: nextAssumptions,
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

export function reconcileStewardEnd(state, deliveredSet, { askedUser = false, aborted = false, interactive = true } = {}) {
	const idleSteward = {
		...state.steward,
		state: "IDLE",
	};
	if (state.globalPause || aborted) {
		return { wake: false, nudge: false, wakeEpoch: idleSteward.wakeEpoch, nextState: { ...state, steward: idleSteward } };
	}

	const undeliveredFrontier = computeUndeliveredFrontier(state, deliveredSet);
	if (hasUnpresentedAssumptions(state) || undeliveredFrontier.length > 0) {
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

	const uncovered = uncoveredFactsOf(state);
	const needsCoverageNudge = uncovered.length > 0 && idleSteward.wakeNudgeStreak < state.limits.maxNudges;
	const needsUnattendedNudge =
		!interactive &&
		(hasUnackedAssumptions(state) ||
			(!hasActiveSubagentWorkers(state) &&
				(computeReadyFrontier(state).length > 0 || pendingSelfDispatchedTodoIds(state).length > 0))) &&
		idleSteward.wakeNudgeStreak < state.limits.maxNudges;

	if (needsCoverageNudge || needsUnattendedNudge) {
		const wakeEpoch = idleSteward.wakeEpoch + 1;
		return {
			wake: true,
			nudge: true,
			wakeEpoch,
			nextState: {
				...state,
				revision: state.revision + 1,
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
