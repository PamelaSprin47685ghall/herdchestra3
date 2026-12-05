// Engine composition root for Herdchestra 3 core (`F / T / A / W` whiteboard).
//
// Pure mechanical wiring: shapes the injected host bag against HOST_CONTRACT,
// instantiates TodoStation and thin tickets, and exposes the engine facade.

import { renderYamlView } from "./station/domain/yaml-view.mjs";
import { TodoStation } from "./station/todo-station.mjs";
import { createHostEffects } from "./tickets/host-effects.mjs";
import { createJournalTicket } from "./tickets/journal-ticket.mjs";
import { createWakeStewardTicket } from "./tickets/wake-steward-ticket.mjs";
import { createWorkerTicket } from "./tickets/worker-ticket.mjs";
import { createToolCatalog } from "./tools/catalog.mjs";

export const HOST_CONTRACT = Object.freeze({
	session: Object.freeze(["roleOf", "isInteractive"]),
	task: Object.freeze(["run"]),
	steward: Object.freeze(["wake"]),
	journal: Object.freeze(["appendEntry"]),
	runHold: Object.freeze(["sync"]),
	ui: Object.freeze(["publishBoard", "publishWorkerLog"]),
	report: Object.freeze(["record"]),
});

export const TICKET_CONTRACT = Object.freeze([
	"runWorker",
	"wakeSteward",
	"persistJournal",
	"syncRunHold",
	"publishBoard",
	"publishWorkerLog",
]);

const DEFAULT_HOST = Object.freeze({
	session: Object.freeze({
		roleOf: () => ({ role: "steward", workerId: null, epoch: null, sessionKey: "steward" }),
		isInteractive: () => true,
	}),
	task: Object.freeze({
		run: () => Promise.resolve({ ok: false, error: "No host task runner bound." }),
	}),
	steward: Object.freeze({
		wake: () => Promise.resolve({ ok: false, error: "No host steward wake bound." }),
	}),
	journal: Object.freeze({
		appendEntry: () => Promise.resolve(),
	}),
	runHold: Object.freeze({
		sync: () => {},
	}),
	ui: Object.freeze({
		publishBoard: () => {},
		publishWorkerLog: () => {},
	}),
	report: Object.freeze({
		record: () => {},
	}),
});

export function shapeHost(raw = {}) {
	const src = raw && typeof raw === "object" ? raw : {};
	const shaped = {};
	for (const group of Object.keys(HOST_CONTRACT)) {
		const rawGroup = src[group] && typeof src[group] === "object" ? src[group] : {};
		const defaults = DEFAULT_HOST[group];
		const target = {};
		for (const key of HOST_CONTRACT[group]) {
			target[key] = typeof rawGroup[key] === "function" ? rawGroup[key] : defaults[key];
		}
		shaped[group] = Object.freeze(target);
	}
	return Object.freeze(shaped);
}

export function createEngine({
	host: rawHost = {},
	limits = null,
	coalesceWakeMs = 50,
	clock = () => Date.now(),
	ownerId = null,
	onDelta = null,
	chinese = null,
	defaultModel = null,
	canDeliverDelta = null,
} = {}) {
	const host = shapeHost(rawHost);
	let station = null;
	const getStation = () => station;

	const runWorker = createWorkerTicket({ host, getStation });
	const wakeSteward = createWakeStewardTicket({ host, getStation, coalesceMs: coalesceWakeMs });
	const persistJournal = createJournalTicket({ host, getStation });

	const tickets = Object.freeze({
		runWorker,
		wakeSteward,
		persistJournal,
		...createHostEffects(host),
	});

	station = new TodoStation({
		tickets,
		limits,
		chinese,
		defaultModel,
		clock,
		ownerId,
		onDelta,
		canDeliverDelta,
		isInteractive: () => Boolean(host.session.isInteractive()),
	});

	const tools = createToolCatalog({ station, host });

	return Object.freeze({
		station,
		subscribe: (...args) => station.subscribe(...args),
		unsubscribe: (...args) => station.unsubscribe(...args),
		markNeedsFullResync: (...args) => station.markNeedsFullResync(...args),
		formatYaml: renderYamlView,
		drainDeltas: (...args) => station.drainDeltas(...args),
		tools,
		get stewardSystemPrompt() {
			return station.stewardSystemPrompt();
		},
	});
}
