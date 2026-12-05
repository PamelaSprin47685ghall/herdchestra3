// Bounded subscriber-scoped change stream for `todo://` entities.
// Never exposes directory/board listings to Workers; subscribers receive only
// updates for entities they explicitly know (via closure or targeted read).

export class TodoDelta {
	#subscribers = new Map();
	#events = [];
	#seq = 0;
	#delivering = false;

	subscribe(id, entity) {
		if (!id || !entity) return;
		let sub = this.#subscribers.get(id);
		if (!sub) {
			sub = { entities: new Map(), cursor: this.#seq, needsFullResync: false };
			this.#subscribers.set(id, sub);
		}
		if (!sub.entities.has(entity)) sub.entities.set(entity, this.#seq);
	}

	subscribeMany(id, entities = []) {
		for (const entity of entities) this.subscribe(id, entity);
	}

	unsubscribe(id) {
		this.#subscribers.delete(id);
	}

	markNeedsFullResync(id) {
		const sub = this.#subscribers.get(id);
		if (sub) sub.needsFullResync = true;
	}

	entities(id) {
		return [...(this.#subscribers.get(id)?.entities.keys() ?? [])];
	}

	append(boardRevision, entity, op, changes) {
		const event = { seq: ++this.#seq, boardRevision, entity, op, summary: `${entity} ${op}`, changes };
		this.#events.push(event);
		if (this.#events.length > 512) this.#events.shift();
	}

	drain(id) {
		const sub = this.#subscribers.get(id);
		if (!sub) return [];
		const gap = this.#events.length > 0 && sub.cursor < this.#events[0].seq - 1;
		const allSince = sub.entities.get("*") ?? Infinity;
		const filterEvents = () =>
			this.#events.filter((e) => e.seq > sub.cursor && e.seq > Math.min(allSince, sub.entities.get(e.entity) ?? Infinity));
		if (sub.needsFullResync || gap) {
			const deltas = gap ? [] : filterEvents();
			sub.needsFullResync = false;
			sub.cursor = this.#seq;
			return { fullResync: true, deltas };
		}
		const events = filterEvents();
		sub.cursor = this.#seq;
		return events;
	}

	deliveries(canDeliver) {
		if (this.#delivering) return [];
		this.#delivering = true;
		try {
			const candidates = [...this.#subscribers.keys()];
			const eligible = candidates.filter((id) => !canDeliver || canDeliver(id));
			const result = [];
			for (const id of eligible) {
				const sub = this.#subscribers.get(id);
				if (!sub || sub.needsFullResync || (this.#events.length > 0 && sub.cursor < this.#events[0].seq - 1)) continue;
				const deltas = this.drain(id);
				if (deltas.length > 0) result.push({ subscriberId: id, deltas });
			}
			return result;
		} finally {
			this.#delivering = false;
		}
	}
}
