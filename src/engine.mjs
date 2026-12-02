// Engine composition root for Herdchestra 3 core.
//
// Pure mechanical wiring: validates/shapes the injected host bag against
// HOST_CONTRACT, instantiates BoardStation and thin tickets, and exposes
// native Kanban actions and virtual documents.

import { BoardStation } from "./station/board-station.mjs";
import { buildStewardSystemPrompt } from "./station/domain/prompts.mjs";
import { renderKanbanDocument } from "./station/domain/kanban-document.mjs";
import { renderYamlView } from "./station/domain/yaml-view.mjs";
import { createCardTicket } from "./tickets/card-ticket.mjs";
import { createPersistTicket } from "./tickets/persist-ticket.mjs";
import { createWakeStewardTicket } from "./tickets/wake-steward-ticket.mjs";
import { createToolCatalog } from "./tools/catalog.mjs";

export const HOST_CONTRACT = Object.freeze({
	session: Object.freeze(["roleOf", "isInteractive"]),
	task: Object.freeze(["run"]),
	steward: Object.freeze(["wake"]),
	storage: Object.freeze(["loadBoard", "saveBoard", "appendCardLog"]),
	runHold: Object.freeze(["sync"]),
	ui: Object.freeze(["publishBoard"]),
	report: Object.freeze(["record"]),
});

export const TICKET_CONTRACT = Object.freeze([
	"runStage",
	"wakeSteward",
	"persistBoard",
	"syncRunHold",
	"publishBoard",
]);

const DEFAULT_HOST = Object.freeze({
	session: Object.freeze({
		roleOf: () => ({ role: "steward", cardId: null, epoch: null }),
		isInteractive: () => true,
	}),
	task: Object.freeze({
		run: async () => ({ ok: false, error: "No host task runner bound." }),
	}),
	steward: Object.freeze({
		wake: async () => ({ ok: false, error: "No host steward wake bound." }),
	}),
	storage: Object.freeze({
		loadBoard: async () => null,
		saveBoard: async () => {},
		appendCardLog: async () => {},
	}),
	runHold: Object.freeze({
		sync: () => {},
	}),
	ui: Object.freeze({
		publishBoard: () => {},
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
	canDeliverDelta = null,
} = {}) {
	const host = shapeHost(rawHost);
	let station = null;
	const getStation = () => station;

	const runStage = createCardTicket({ host, getStation });
	const wakeSteward = createWakeStewardTicket({ host, getStation, coalesceMs: coalesceWakeMs });
	const persistBoard = createPersistTicket({ host, getStation });

	const tickets = Object.freeze({
		runStage,
		wakeSteward,
		persistBoard,
		syncRunHold(active) {
			try {
				host.runHold.sync(Boolean(active));
			} catch (error) {
				host.report.record("run-hold", error);
			}
		},
		publishBoard(snapshot) {
			try {
				host.ui.publishBoard(snapshot);
			} catch (error) {
				host.report.record("publish-board", error);
			}
		},
	});

	station = new BoardStation({
		tickets,
		limits,
		clock,
		ownerId,
		onDelta,
		canDeliverDelta,
		isInteractive: () => Boolean(host.session.isInteractive()),
	});

	const tools = createToolCatalog({ station, host });

	async function restoreFromDisk() {
		try {
			const raw = await host.storage.loadBoard();
			if (raw === null || raw === undefined) return { ok: true, restored: false, recoveredCardIds: [] };
			const res = station.restore(raw);
			if (!res.ok) {
				host.report.record("restore", new Error(res.message), { code: res.code });
				return res;
			}
			return { ok: true, restored: true, ...res };
		} catch (error) {
			host.report.record("restore", error);
			return { ok: false, code: "RESTORE_ERROR", message: error instanceof Error ? error.message : String(error) };
		}
	}

	return Object.freeze({
		station,
		readKanban(uri, options) {
			return options?.peerBoard
				? renderKanbanDocument(options.peerBoard, uri, options)
				: station.readKanban(uri, options);
		},
		editKanban: (...args) => station.editKanban(...args),
		writeKanban: (...args) => station.writeKanban(...args),
		subscribe: (...args) => station.subscribe(...args),
		unsubscribe: (...args) => station.unsubscribe(...args),
		markNeedsFullResync: (...args) => station.markNeedsFullResync(...args),
		formatYaml: renderYamlView,
		drainDeltas: (...args) => station.drainDeltas(...args),
		tools,
		restoreFromDisk,
		stewardSystemPrompt: buildStewardSystemPrompt(),
	});
}
