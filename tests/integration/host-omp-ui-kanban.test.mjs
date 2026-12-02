// Orthogonal Kanban UI bridge tests:
//   - host-omp <-> host-omp-ui live EventBus communication with ZERO cross-imports
//   - UiBridgeStation kanban.update, kanban.control, kanban.card_log
//   - Disk .kanban/board.json + .kanban/cards/<id>.log reading
//   - Web React protocol store reducer for kanban.update, snapshot.kanban, kanban.card_log

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createKanbanStorage } from "../../host-omp/src/host/storage.mjs";
import { wireUiExtension } from "../../host-omp-ui/src/activation/index.mjs";
import { createKanbanObserver } from "../../host-omp-ui/src/host/kanban-watcher.mjs";
import { createHostTickets } from "../../host-omp-ui/src/host/tickets/host-tickets.mjs";
import { buildBridgeCapabilities } from "../../host-omp-ui/src/activation/tickets.mjs";
import { createUiBridgeStation } from "../../host-omp-ui/src/station/ui-bridge-station.mjs";
import { createInitialWebState, reduceWebState } from "../../host-omp-ui/web/src/protocol/store.ts";

const tempDirs = [];

function makeTempDir() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "herd3-ui-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetProcessRegistry();
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function createSharedEventBus() {
	const listeners = new Map();
	return {
		on(channel, fn) {
			if (!listeners.has(channel)) listeners.set(channel, new Set());
			listeners.get(channel).add(fn);
			return () => listeners.get(channel)?.delete(fn);
		},
		off(channel, fn) {
			listeners.get(channel)?.delete(fn);
		},
		emit(channel, payload) {
			for (const fn of [...(listeners.get(channel) ?? [])]) fn(payload);
		},
	};
}

describe("host-omp-ui Kanban integration", () => {
	test("live EventBus bridges host-omp BoardStation <-> UiBridgeStation <-> Web reducer cleanly", async () => {
		const cwd = makeTempDir();
		const events = createSharedEventBus();
		const handlers = new Map();
		const pi = {
			events,
			on(ev, fn) {
				if (!handlers.has(ev)) handlers.set(ev, []);
				handlers.get(ev).push(fn);
			},
			registerTool() {},
			registerCommand() {},
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools: async () => {},
			sendUserMessage: async () => {},
		};

		const wired = wireExtension(pi, {}, {
			cwd,
			coalesceWakeMs: 0,
			runSubprocess: () => new Promise(() => {}), // stay running to test pause/stop/cancel
		});
		const rootCtx = { cwd, hasUI: true, agent: { id: "main", kind: "main" }, abort() {} };
		for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start" }, rootCtx);

		const broadcasts = [];
		const directFrames = [];
		let uiStation = null;
		const server = {
			broadcast: (frame) => broadcasts.push(frame),
			sendToClient: (clientId, frame) => directFrames.push({ clientId, frame }),
		};
		const tickets = createHostTickets({ pi, ctx: rootCtx, getServer: () => server });
		const caps = buildBridgeCapabilities({
			tickets,
			onResult: (event, res) => uiStation.reconcileTicketResult(event, res),
		});
		uiStation = createUiBridgeStation({ cwd, capabilities: { dispatch: caps.dispatch } });

		const observer = createKanbanObserver({
			pi,
			cwd,
			onBoard: (board) => uiStation.onKanbanUpdate(board),
		});

		try {
			// Steward emits a card directly on host-omp.
			wired.engine.station.onUserPrompt();
			const applied = wired.engine.station.executeTriageApply({
				emit: [
					{
						title: "Build Kanban 5-column board",
						mission: "Render live 5 columns + drawer",
						guards: ["Finish directly"],
						checks: ["Inspect 5 columns in browser"],
						scope: ["host-omp-ui/web/src/components/KanbanBoard.tsx"],
					},
				],
			});
			const cardId = applied.emitted[0].id;

			// UiBridgeStation received live update over pi.events and included it in snapshot().
			const snap = uiStation.snapshot();
			expect(snap.kanban).not.toBeNull();
			expect(snap.kanban.counts.inProgress).toBe(1);
			expect(snap.kanban.cards[0].id).toBe(cardId);

			// Web browser sends `kanban.control` pause -> reaches host-omp via pi.events!
			uiStation.onClientCommand("c1", { type: "kanban.control", action: "pause", requestId: "req-1" });
			await Bun.sleep(10);
			expect(wired.engine.station.snapshot().enginePaused).toBe(true);

			// Web browser sends `kanban.control` stop -> hard stops and returns card to todo!
			uiStation.onClientCommand("c1", { type: "kanban.control", action: "stop", requestId: "req-2" });
			await Bun.sleep(10);
			expect(wired.engine.station.snapshot().globalPause).toBe(true);
			expect(wired.engine.station.snapshot().cards[0].column).toBe("todo");

			// Write a card log entry and request it via `kanban.card_log`.
			const storage = createKanbanStorage(cwd);
			await storage.appendCardLog(cardId, { type: "tool", toolName: "read", text: "read board.tsx" });
			uiStation.onClientCommand("c1", { type: "kanban.card_log", cardId, requestId: "req-log" });
			await Bun.sleep(20);

			const logFrame = directFrames.find((f) => f.frame.type === "kanban.card_log");
			expect(logFrame).toBeDefined();
			expect(logFrame.frame.cardId).toBe(cardId);
			expect(logFrame.frame.entries.some((e) => e.toolName === "read")).toBe(true);

			// Verify Web React store reducer hydrates snapshot.kanban, kanban.update, and kanban.card_log!
			let web = createInitialWebState();
			web = reduceWebState(web, { type: "snapshot", payload: snap });
			expect(web.kanban?.cards[0].id).toBe(cardId);

			const lastKanbanFrame = broadcasts.filter((f) => f.type === "kanban.update").at(-1);
			expect(lastKanbanFrame).toBeDefined();
			web = reduceWebState(web, lastKanbanFrame);
			expect(web.kanban?.globalPause).toBe(true);

			web = reduceWebState(web, logFrame.frame);
			expect(web.kanbanLogs[cardId]?.length).toBeGreaterThanOrEqual(1);
		} finally {
			observer.dispose();
		}
	});

	test("subagent wireUiExtension lifecycle does not clobber or tear down the main session UI runtime", async () => {
		const cwd = makeTempDir();
		const makeUiPi = () => {
			const handlers = new Map();
			const commands = new Map();
			return {
				handlers,
				commands,
				events: createSharedEventBus(),
				on(ev, fn) {
					if (!handlers.has(ev)) handlers.set(ev, []);
					handlers.get(ev).push(fn);
				},
				async emit(ev, payload, ctx) {
					for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
				},
				registerCommand(name, def) {
					commands.set(name, def);
				},
			};
		};
		const mainPi = makeUiPi();
		const subPi = makeUiPi();
		wireUiExtension(mainPi, { port: 0, token: "test-token" });
		wireUiExtension(subPi, { port: 0, token: "test-token" });

		const mainNotes = [];
		const mainCtx = {
			cwd,
			mode: "headless",
			hasUI: false,
			agent: { id: "Main", kind: "main" },
			sessionManager: { getSessionId: () => "s1", getSessionFile: () => null, getSessionName: () => null, getCwd: () => cwd, getBranch: () => [] },
			ui: { notify: (msg, level) => mainNotes.push({ msg, level }) },
		};
		const subCtx = {
			cwd,
			mode: "headless",
			hasUI: false,
			agent: { id: "K-001-devops", kind: "sub" },
			sessionManager: { getSessionId: () => "s2", getSessionFile: () => null, getSessionName: () => null, getCwd: () => cwd, getBranch: () => [] },
		};

		await mainPi.emit("session_start", {}, mainCtx);
		await subPi.emit("session_start", {}, subCtx);
		await subPi.emit("session_shutdown", {}, subCtx);

		await mainPi.commands.get("web").handler("", mainCtx);
		expect(mainNotes.at(-1)?.msg ?? "").not.toContain("session is not a main session");
		expect(mainNotes.at(-1)?.msg ?? "").not.toContain("no active main session");
		await mainPi.emit("session_shutdown", {}, mainCtx);
	});
});
