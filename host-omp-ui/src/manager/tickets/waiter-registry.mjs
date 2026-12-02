// Ticket-side waiter registry: keyed waiter sets and their deadlines.
//
// The station owns the agent facts; this registry owns the waiting flow. The
// station announces lifecycle transitions and never touches a waiter table;
// this module subscribes at construction, before any socket can deliver a
// frame. Tables are keyed by conversation id and launch id so concurrent
// waiters share one wakeup, and every waiter settles exactly once — on a
// registration, on its deadline, or on close.

export function createWaiterRegistry({
	station,
	events,
	schedule = setTimeout,
	clearTimer = clearTimeout,
} = {}) {
	const sessionWaiters = new Map(); // sessionId -> Set<finish>
	const launchWaiters = new Map(); // launchId -> Set<finish>

	function waitFor(table, id, predicate, timeout) {
		if (typeof id !== "string" || !id) return Promise.resolve(null);
		const known = station?.findAgent?.(predicate);
		if (known) return Promise.resolve(known);
		return new Promise((done) => {
			let waiters = table.get(id);
			if (!waiters) table.set(id, (waiters = new Set()));
			let deadline = null;
			const finish = (agent) => {
				if (deadline !== null) clearTimer(deadline);
				waiters.delete(finish);
				if (!waiters.size) table.delete(id);
				done(agent);
			};
			waiters.add(finish);
			deadline = schedule(() => finish(null), timeout);
		});
	}

	function notify(table, id, agent) {
		if (typeof id !== "string" || !id) return;
		for (const finish of [...(table.get(id) ?? [])]) finish(agent);
	}

	function waitForSession(sessionId, timeout = 15000) {
		return waitFor(sessionWaiters, sessionId, (agent) => agent.session?.id === sessionId, timeout);
	}

	function waitForLaunch(launchId, timeout = 15000) {
		return waitFor(launchWaiters, launchId, (agent) => agent.launchId === launchId, timeout);
	}

	function releaseAll() {
		for (const waiters of [...sessionWaiters.values()]) for (const finish of [...waiters]) finish(null);
		for (const waiters of [...launchWaiters.values()]) for (const finish of [...waiters]) finish(null);
	}

	events?.on?.("agent", (agent) => {
		notify(sessionWaiters, agent?.session?.id, agent);
		notify(launchWaiters, agent?.launchId, agent);
	});
	events?.on?.("closed", releaseAll);

	return { waitForSession, waitForLaunch, releaseAll };
}
