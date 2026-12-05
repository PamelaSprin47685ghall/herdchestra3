// Orthogonal Whiteboard UI bridge tests (`host-omp` <-> `host-omp-ui`):
//   - Live `pi.events` communication (`kanban:board`, `kanban:command`, `kanban:log`) with zero cross-imports
//   - Official `.jsonl` branch hydration (`herdchestra3:state` custom entries) with ZERO `.kanban/` disk files
//   - Web React protocol store reducer for `kanban.update`, `snapshot.kanban`, `kanban.card_log`

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { JOURNAL_CUSTOM_TYPE } from "../../host-omp/src/host/journal.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createKanbanObserver } from "../../host-omp-ui/src/host/kanban-watcher.mjs";
import { createSessionAdapter } from "../../host-omp-ui/src/host/session-adapter.mjs";
import { updateStationUsage } from "../../host-omp-ui/src/host/session-snapshot.mjs";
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

test("Web usage keeps branch-backed worker spend separate from context", () => {
	const entries = [
		{ type: "message", message: { role: "assistant", usage: { input: 10, output: 5 } } },
		{ type: "model_usage", usage: { input: 20, cacheRead: 10, cacheWrite: 5, cost: { total: 0.125 } } },
		{ type: "custom", tokens: 9000 },
	];
	const context = { tokens: 300, percent: 3 };
	const adapter = createSessionAdapter({
		ctx: { sessionManager: { getBranch: () => entries }, getContextUsage: () => context },
	});
	const station = createUiBridgeStation();
	updateStationUsage(station, adapter);
	expect(station.snapshot().usage).toEqual({
		tokens: { input: 30, output: 5, cacheRead: 10, cacheWrite: 5, total: 50 },
		cost: { total: 0.125 },
		context,
	});
});

describe("host-omp-ui Whiteboard integration (zero .kanban/ disk files)", () => {
	test("hydrates F/T/A/W state from official .jsonl branch and streams live updates + Worker logs over pi.events", async () => {
		const cwd = makeTempDir();
		const events = createSharedEventBus();
		const journalEntries = [];
		const manager = {
			getSessionId: () => "sess-1",
			getLeafId: () => `leaf-${journalEntries.length}`,
			getRecordedCwd: () => cwd,
			getBranch: () => journalEntries,
			getEntries: () => journalEntries,
			appendCustomEntry(customType, data) {
				journalEntries.push({ id: `e-${journalEntries.length + 1}`, type: "custom", customType, data });
				return `e-${journalEntries.length}`;
			},
		};

		const handlers = new Map();
		const piHost = {
			events,
			on(ev, fn) {
				if (!handlers.has(ev)) handlers.set(ev, []);
				handlers.get(ev).push(fn);
			},
			registerTool() {},
			registerCommand() {},
			getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "edit" }, { name: "todo" }],
			getActiveTools: () => ["read", "write", "edit", "todo"],
			setActiveTools: async () => {},
			sendUserMessage: async () => {},
		};
		const wired = wireExtension(piHost, {}, { cwd, loadOmp: async () => ({}) });
		const rootCtx = { cwd, hasUI: true, sessionManager: manager };
		for (const fn of handlers.get("session_start") ?? []) await fn({}, rootCtx);

		const uiStation = createUiBridgeStation({ cwd });
		const receivedLogs = [];
		const observer = createKanbanObserver({
			pi: { events },
			getAdapter: () => ({ branch: () => journalEntries }),
			onBoard: (board) => uiStation.onKanbanUpdate(board),
			onLog: (log) => receivedLogs.push(log),
		});

		try {
			// Emit user input -> Fact F-001
			for (const fn of handlers.get("input") ?? []) {
				await fn({ type: "input", text: "Fix parser bug." }, rootCtx);
			}
			wired.engine.station.writeUri("todo://new:1/key", "Fix parser bug.", { role: "steward" });
			wired.engine.station.writeUri("todo://new:1/value", "Parser accepts valid input", { role: "steward" });
			wired.engine.station.recordWorkerLog("W-001", { type: "progress", status: "running", tokens: 42 });

			const uiSnap = uiStation.snapshot();
			expect(uiSnap.kanban.facts).toHaveLength(1);
			expect(uiSnap.kanban.facts[0].id).toBe("F-001");
			expect(uiSnap.kanban.facts[0].covered).toBe(true);
			expect(uiSnap.kanban.todos[0]).toMatchObject({ id: "T-001", ready: true });
			expect(receivedLogs.at(-1)).toMatchObject({ workerId: "W-001" });

			// Verify zero .kanban directory created on disk, while official .jsonl holds herdchestra3:state
			expect(existsSync(path.join(cwd, ".kanban"))).toBe(false);
			expect(journalEntries.some((e) => e.customType === JOURNAL_CUSTOM_TYPE)).toBe(true);

			// Verify Web store reducer consumes kanban.update & kanban.card_log cleanly
			let web = createInitialWebState();
			web = reduceWebState(web, { type: "kanban.update", board: uiSnap.kanban });
			web = reduceWebState(web, { type: "kanban.card_log", cardId: "W-001", entries: receivedLogs.at(-1).entries });
			expect(web.kanban?.todos[0]?.id).toBe("T-001");
			expect(web.kanbanLogs["W-001"]).toHaveLength(1);

			await Bun.sleep(5);
			// Verify standalone cold observer hydrates directly from .jsonl branch entries without live host
			const coldUpdates = [];
			const coldObserver = createKanbanObserver({
				pi: {},
				getAdapter: () => ({ branch: () => journalEntries }),
				onBoard: (b) => coldUpdates.push(b),
			});
			expect(coldUpdates).toHaveLength(1);
			expect(coldUpdates[0].todos[0].id).toBe("T-001");
			coldObserver.dispose();
		} finally {
			observer.dispose();
		}
	});
});
