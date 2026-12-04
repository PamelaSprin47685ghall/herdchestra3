// Orthogonal Kanban UI bridge tests:
//   - host-omp <-> host-omp-ui live EventBus communication with ZERO cross-imports
//   - UiBridgeStation kanban.update, kanban.control, kanban.card_log
//   - Disk .kanban/board.json + .kanban/cards/<id>.log reading
//   - Web React protocol store reducer for kanban.update, snapshot.kanban, kanban.card_log

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createKanbanStorage } from "../../host-omp/src/host/storage.mjs";
import { wireUiExtension } from "../../host-omp-ui/src/activation/index.mjs";
import { createSessionAdapter } from "../../host-omp-ui/src/host/session-adapter.mjs";
import { updateStationUsage } from "../../host-omp-ui/src/host/session-snapshot.mjs";
import { createKanbanObserver } from "../../host-omp-ui/src/host/kanban-watcher.mjs";
import { createHostTickets } from "../../host-omp-ui/src/host/tickets/host-tickets.mjs";
import { buildBridgeCapabilities } from "../../host-omp-ui/src/activation/tickets.mjs";
import { createUiBridgeStation } from "../../host-omp-ui/src/station/ui-bridge-station.mjs";
import { createInitialWebState, reduceWebState } from "../../host-omp-ui/web/src/protocol/store.ts";

test("Web usage keeps branch-backed worker spend separate from context", () => {
	const entries = [
		{ type: "message", message: { role: "assistant", usage: { input: 10, output: 5 } } },
		{ type: "model_usage", usage: { input: 20, cacheRead: 10, cacheWrite: 5, cost: { total: 0.125 } } },
		{ type: "custom", tokens: 9000 },
	];
	const context = { tokens: 300, percent: 3 };
	const adapter = createSessionAdapter({ ctx: { sessionManager: { getBranch: () => entries }, getContextUsage: () => context } });
	const station = createUiBridgeStation();
	updateStationUsage(station, adapter);
	expect(station.snapshot().usage).toEqual({ tokens: { input: 30, output: 5, cacheRead: 10, cacheWrite: 5, total: 50 }, cost: { total: 0.125 }, context });
});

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
	test("hydrates and watches primary and owner documents for bus and disk snapshots", async () => {
		const cwd = makeTempDir();
		const root = path.join(cwd, ".kanban");
		const ownerRoot = path.join(root, "owners", "peer");
		const board = { revision: 1, cards: [{ id: "K-001", title: "Title", mission: "legacy", estimatedMinutes: 10, contextUsage: { tokens: 4 } }], triage: [{ id: "T-001", title: "Triage", body: "legacy body" }] };
		for (const dir of [root, ownerRoot]) {
			for (const [kind, id] of [["cards", "K-001"], ["triage", "T-001"]]) mkdirSync(path.join(dir, kind, id), { recursive: true });
			writeFileSync(path.join(dir, "cards", "K-001", "SKILL.md"), "---\nname: work\ndescription: Live summary\n---\n<script>unsafe</script>");
			writeFileSync(path.join(dir, "triage", "T-001", "SKILL.md"), "arbitrary text");
		}
		writeFileSync(path.join(root, "board.json"), JSON.stringify(board));
		const events = createSharedEventBus();
		const updates = [];
		const observer = createKanbanObserver({ pi: { events }, cwd, onBoard: (snapshot) => updates.push(snapshot) });
		const waitFor = async (predicate) => {
			for (let i = 0; i < 100; i++) { if (predicate()) return; await Bun.sleep(20); }
			throw new Error("Timed out waiting for board update");
		};
		try {
			await waitFor(() => updates.at(-1)?.cards[0].summary === "Live summary");
			expect(updates.at(-1).cards[0].content).toContain("<script>unsafe</script>");
			expect(updates.at(-1).triage[0]).toMatchObject({ content: "arbitrary text", summary: "Triage" });
			writeFileSync(path.join(root, "cards", "K-001", "SKILL.md"), "---\nbad: [\n---\nRaw");
			await waitFor(() => updates.at(-1)?.cards[0].content.endsWith("Raw"));
			expect(updates.at(-1).cards[0].summary).toBe("Title");
			events.emit("kanban:board", { ...board, revision: 2, docsRoot: ownerRoot });
			await waitFor(() => updates.at(-1)?.revision === 2);
			expect(updates.at(-1).cards[0].summary).toBe("Live summary");
			writeFileSync(path.join(ownerRoot, "cards", "K-001", "SKILL.md"), "---\ndescription: Owner edit\n---\nChanged");
			await waitFor(() => updates.at(-1)?.cards[0].summary === "Owner edit");
			expect(updates.at(-1).cards[0]).toMatchObject({ estimatedMinutes: 10, contextUsage: { tokens: 4 } });
			mkdirSync(path.join(ownerRoot, "cards", "K-001", "devops"));
			writeFileSync(path.join(ownerRoot, "cards", "K-001", "devops", "SKILL.md"), "---\ndescription: Owner delivery\n---\nOwner raw");
			await waitFor(() => updates.at(-1)?.cards[0].devopsDeliverable?.summary === "Owner delivery");
			writeFileSync(path.join(ownerRoot, "cards", "K-001", "devops", "SKILL.md"), "Owner changed");
			await waitFor(() => updates.at(-1)?.cards[0].devopsDeliverable?.content === "Owner changed");
			rmSync(path.join(ownerRoot, "cards", "K-001", "devops"), { recursive: true });
			symlinkSync(path.join(root, "cards", "K-001"), path.join(ownerRoot, "cards", "K-001", "devops"));
			await waitFor(() => updates.at(-1)?.cards[0].devopsDeliverable === null);
			rmSync(path.join(ownerRoot, "cards", "K-001", "SKILL.md"));
			await waitFor(() => updates.at(-1)?.cards[0].content === "legacy");
			expect(updates.at(-1).cards[0].summary).toBe("Title");
		} finally { observer.dispose(); }
	});
	test("rejects symlinked card and triage documents in primary and owner roots", async () => {
		const cwd = makeTempDir();
		const root = path.join(cwd, ".kanban");
		const ownerRoot = path.join(root, "owners", "peer");
		const outside = path.join(cwd, "outside");
		mkdirSync(outside);
		writeFileSync(path.join(outside, "SKILL.md"), "SECRET");
		const board = { revision: 1, cards: [{ id: "K-001", mission: "safe card" }, { id: "K-002", mission: "safe directory card" }], triage: [{ id: "T-001", body: "safe triage" }, { id: "T-002", body: "safe directory triage" }] };
		for (const dir of [root, ownerRoot]) {
			for (const [kind, fileId, dirId] of [["cards", "K-001", "K-002"], ["triage", "T-001", "T-002"]]) {
				mkdirSync(path.join(dir, kind, fileId), { recursive: true });
				symlinkSync(path.join(outside, "SKILL.md"), path.join(dir, kind, fileId, "SKILL.md"));
				symlinkSync(outside, path.join(dir, kind, dirId));
			}
		}
		writeFileSync(path.join(root, "board.json"), JSON.stringify(board));
		const events = createSharedEventBus();
		const updates = [];
		const observer = createKanbanObserver({ pi: { events }, cwd, onBoard: (snapshot) => updates.push(snapshot) });
		const waitFor = async (predicate) => {
			for (let i = 0; i < 100; i++) { if (predicate()) return; await Bun.sleep(20); }
			throw new Error("Timed out waiting for board update");
		};
		const assertSafe = () => {
			expect(updates.at(-1).cards.map((item) => item.content)).toEqual(["safe card", "safe directory card"]);
			expect(updates.at(-1).triage.map((item) => item.content)).toEqual(["safe triage", "safe directory triage"]);
		};
		try {
			await waitFor(() => updates.length > 0);
			assertSafe();
			events.emit("kanban:board", { ...board, revision: 2, docsRoot: ownerRoot });
			await waitFor(() => updates.at(-1)?.revision === 2);
			assertSafe();
		} finally { observer.dispose(); }
	});
	test("refreshes role deliverables created after startup and falls back after removal", async () => {
		const cwd = makeTempDir();
		const root = path.join(cwd, ".kanban");
		const card = path.join(root, "cards", "K-001");
		mkdirSync(card, { recursive: true });
		const board = { revision: 1, cards: [{ id: "K-001", devopsReport: "old delivery", lastFeedback: "old feedback", report: "final" }] };
		writeFileSync(path.join(root, "board.json"), JSON.stringify(board));
		const updates = [];
		const observer = createKanbanObserver({ cwd, onBoard: (snapshot) => updates.push(snapshot) });
		const waitFor = async (predicate) => {
			for (let i = 0; i < 150; i++) { if (predicate(updates.at(-1)?.cards[0])) return; await Bun.sleep(20); }
			throw new Error("Timed out waiting for role update");
		};
		try {
			await waitFor((item) => item?.devopsDeliverable === null);
			for (const role of ["devops", "qa"]) {
				mkdirSync(path.join(card, role, "nested"), { recursive: true });
				writeFileSync(path.join(card, role, "SKILL.md"), role === "qa" ? "---\nbad: [\n---\nraw" : "---\nname: build\ndescription: Delivery\n---\n<script>raw</script>");
				writeFileSync(path.join(card, role, "nested", "z.txt"), "z");
				writeFileSync(path.join(card, role, "a.txt"), "a");
			}
			await waitFor((item) => item?.devopsDeliverable?.files.length === 2 && item?.qaDeliverable?.files.length === 2);
			expect(updates.at(-1).cards[0].devopsDeliverable).toMatchObject({ name: "build", summary: "Delivery", files: ["a.txt", "nested/z.txt"] });
			expect(updates.at(-1).cards[0].qaDeliverable.summary).toBeNull();
			writeFileSync(path.join(card, "qa", "nested", "z.txt"), "changed");
			rmSync(path.join(card, "devops", "a.txt"));
			await waitFor((item) => item?.devopsDeliverable?.files.length === 1);
			rmSync(path.join(card, "qa", "SKILL.md"));
			await waitFor((item) => item?.qaDeliverable === null);
			expect(updates.at(-1).cards[0].lastFeedback).toBe("old feedback");
		} finally { observer.dispose(); }
	});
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

			// Hydration is asynchronous because SKILL.md is read from disk.
			await Bun.sleep(30);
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

	test("observer follows the session canonical cwd across a cross-directory rebind", async () => {
		const dirA = makeTempDir();
		const dirB = makeTempDir();
		for (const [dir, tag] of [[dirA, "board-in-a"], [dirB, "board-in-b"]]) {
			mkdirSync(path.join(dir, ".kanban", "cards", "K-001"), { recursive: true });
			writeFileSync(path.join(dir, ".kanban", "cards", "K-001", "SKILL.md"), `---\ndescription: ${tag}\n---\nbody`);
			writeFileSync(path.join(dir, ".kanban", "board.json"), JSON.stringify({ revision: 1, cards: [{ id: "K-001", title: tag }], triage: [] }));
		}
		const events = createSharedEventBus();
		const updates = [];
		// The live cwd starts at dirB (the launch directory); after a resume the
		// session's canonical directory becomes dirA. The observer must re-point.
		let liveCwd = dirB;
		const observer = createKanbanObserver({ pi: { events }, cwd: () => liveCwd, onBoard: (snapshot) => updates.push(snapshot) });
		const waitFor = async (predicate) => {
			for (let i = 0; i < 100; i++) { if (predicate()) return; await Bun.sleep(20); }
			throw new Error("Timed out waiting for board update");
		};
		try {
			await waitFor(() => updates.at(-1)?.cards[0]?.title === "board-in-b");
			// Cross-directory resume: the session now canonically belongs to dirA.
			liveCwd = dirA;
			observer.refresh();
			await waitFor(() => updates.at(-1)?.cards[0]?.title === "board-in-a");
			// And the watcher now observes dirA's tree, not dirB's.
			writeFileSync(path.join(dirA, ".kanban", "cards", "K-001", "SKILL.md"), "---\ndescription: a-edit\n---\nchanged");
			await waitFor(() => updates.at(-1)?.cards[0]?.summary === "a-edit");
		} finally { observer.dispose(); }
	});
});
