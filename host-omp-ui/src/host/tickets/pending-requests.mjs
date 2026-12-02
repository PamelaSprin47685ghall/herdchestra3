// The web side of a dialog race: one pending request per browser promise.
//
// The station owns the *interaction ledger* (which dialogs are open). This
// module owns the complementary fact: which browser promises are still waiting
// for an answer, and how each one is released. A request leaves the table on
// exactly one path — settle, reject, or abort — so a late answer is a clean
// `not_found` instead of a second resolution.

export function createPendingRequests() {
	const open = new Map();
	let sequence = 0;

	return {
		/** Register the resolver pair for one request; returns its id. */
		add(entry) {
			const id = `i${++sequence}`;
			open.set(id, entry);
			return id;
		},
		get(id) {
			return open.get(id);
		},
		/** Remove and return the entry, if still present. */
		take(id) {
			const entry = open.get(id);
			if (!entry) return undefined;
			open.delete(id);
			return entry;
		},
		ids() {
			return [...open.keys()];
		},
		get size() {
			return open.size;
		},
	};
}
