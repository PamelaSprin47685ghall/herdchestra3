// The station's two outward lifecycle facts, as a synchronous emitter.
//
// The station is a state owner, not a waiter: it announces that an agent
// registered and that it closed. The waiter registry (a ticket-side owner)
// subscribes once at construction, before any socket can deliver a frame, so
// nothing is patched onto the station after it exists.

export function createStationEvents() {
	const listeners = new Map();

	return {
		on(name, listener) {
			let set = listeners.get(name);
			if (!set) listeners.set(name, (set = new Set()));
			set.add(listener);
			return () => set.delete(listener);
		},
		emit(name, value) {
			for (const listener of [...(listeners.get(name) ?? [])]) {
				try {
					listener(value);
				} catch {
					// A subscriber must not break the station's own bookkeeping.
				}
			}
		},
	};
}
