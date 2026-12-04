// Engine composition root for Herdchestra 3 core.
//
// Pure mechanical wiring: validates/shapes the injected host bag against
// HOST_CONTRACT, instantiates BoardStation and thin tickets, and exposes
// native Kanban actions and file change notifications.

import { BoardStation } from "./station/board-station.mjs";
import { createRestoreTicket } from "./tickets/restore-ticket.mjs";
import { createHostEffects } from "./tickets/host-effects.mjs";
import { renderYamlView } from "./station/domain/yaml-view.mjs";
import { createSkillTicket, createVerdictTicket } from "./tickets/skill-ticket.mjs";
import { createCardTicket } from "./tickets/card-ticket.mjs";
import { createPersistTicket } from "./tickets/persist-ticket.mjs";
import { createWakeStewardTicket } from "./tickets/wake-steward-ticket.mjs";
import { createToolCatalog } from "./tools/catalog.mjs";

export const HOST_CONTRACT = Object.freeze({
	session: Object.freeze(["roleOf", "isInteractive"]),
	task: Object.freeze(["run"]),
	steward: Object.freeze(["wake"]),
	storage: Object.freeze(["loadBoard", "saveBoard", "appendCardLog", "prepareSkill", "readDeliverable", "readSharedFiles", "readDevOpsChronicle", "scanNumberingFloor"]),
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
		run: () => Promise.resolve({ ok: false, error: "No host task runner bound." }),
	}),
	steward: Object.freeze({
		wake: () => Promise.resolve({ ok: false, error: "No host steward wake bound." }),
	}),
	storage: Object.freeze({
		loadBoard: () => Promise.resolve(null),
		saveBoard: () => Promise.resolve(),
		appendCardLog: () => Promise.resolve(),
		prepareSkill: () => undefined,
		readDeliverable: () => undefined,
		readSharedFiles: () => undefined,
		readDevOpsChronicle: () => undefined,
		scanNumberingFloor: () => Promise.resolve({ card: 0, triage: 0 }),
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
	chinese = null,
	defaultModel = null,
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
		...createHostEffects(host),
	});

	station = new BoardStation({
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

	const prepareSkills = createSkillTicket({ host, station });
	const tools = createToolCatalog({ station, host, submitVerdict: createVerdictTicket({ host, station }) });

	const restoreFromDisk = createRestoreTicket({ host, station });

	return Object.freeze({
		station,
		prepareSkills,
		recordKanbanFileChange: (...args) => station.recordKanbanFileChange(...args),
		subscribe: (...args) => station.subscribe(...args),
		unsubscribe: (...args) => station.unsubscribe(...args),
		markNeedsFullResync: (...args) => station.markNeedsFullResync(...args),
		formatYaml: renderYamlView,
		drainDeltas: (...args) => station.drainDeltas(...args),
		tools,
		restoreFromDisk,
		get stewardSystemPrompt() { return station.stewardSystemPrompt(); },
	});
}
