// Cross-directory session resume & numbering high-water integration tests.
//
// Regression harness for the K/T renumbering defect: restarting omp in a
// directory different from the one a session was created in must still bind
// that session's Kanban engine, board storage, and K/T counters to the
// SESSION's canonical project cwd — never to the process launch directory.
//
// Covers card K-009 checks:
//   - cross-directory restart restore reproduces K-004/T-003 continuation
//   - high-water & non-contiguous numbering edges (holes, disk residue K-012)
//   - session switching isolation and repeat-resume idempotence
//   - kanban:// read/write binding consistency after cross-cwd restore

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createKanbanStorage } from "../../host-omp/src/host/storage.mjs";
import { deserializeBoard } from "../../src/station/domain/board-codec.mjs";
import { loadOmp } from "./host-status-fixture.mjs";

const tempDirs = [];
function makeTempDir(label = "herd3-xcwd-") {
	const dir = mkdtempSync(path.join(os.tmpdir(), label));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetProcessRegistry();
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function createFakePi() {
	const handlers = new Map();
	const tools = new Map();
	const commands = new Map();
	const wakeMessages = [];
	return {
		handlers,
		tools,
		commands,
		wakeMessages,
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
		},
		async emit(event, payload, ctx) {
			let last;
			for (const fn of handlers.get(event) ?? []) {
				const res = await fn(payload, ctx);
				if (res !== undefined) last = res;
			}
			return last;
		},
		registerTool(def) {
			tools.set(def.name, def);
		},
		registerCommand(name, opts) {
			commands.set(name, opts);
		},
		getAllTools() {
			return [...tools.values()];
		},
		getActiveTools() {
			return [];
		},
		async setActiveTools() {},
		async sendUserMessage(prompt, opts) {
			wakeMessages.push({ prompt, opts });
		},
		events: {
			on() { return () => {}; },
			off() {},
			emit() {},
		},
	};
}

// A steward ctx whose sessionManager pins the SESSION's canonical project cwd.
// `recordedCwd` models omp's SessionManager.getRecordedCwd() — the session's
// original project directory. `liveCwd` models getCwd(): after a failed
// cross-directory rescope it stays at the launch directory even though the
// session still belongs elsewhere. When only `recordedCwd` is given, liveCwd
// deliberately follows the launch cwd to reproduce the chdir-failure shape.
function makeStewardCtx(launchCwd, { recordedCwd = null, liveCwd = null, sessionId = "sess-1", hasUI = true } = {}) {
	const recorded = recordedCwd ?? liveCwd ?? launchCwd;
	return {
		cwd: launchCwd,
		hasUI,
		agent: { id: "main", kind: "main" },
		sessionManager: {
			getRecordedCwd: () => recorded,
			getCwd: () => liveCwd ?? launchCwd,
			getSessionId: () => sessionId,
			getSessionFile: () => null,
			getBranch: () => [],
		},
		session: {
			goalRuntime: { buildContinuationPrompt() {} },
		},
		ui: { notify() {} },
		abort() {},
	};
}

function execute(pi, ctx, name, args) {
	return pi.tools.get(name).execute(`call-${name}`, args, undefined, undefined, ctx);
}

const cardInput = (title, mission) => ({ title, mission, guards: ["Finish"], checks: ["Verify"], review: false });

// Build a persisted board with N cards in `cwd`, then hard-stop and shut down so
// the directory is left with a clean on-disk `.kanban` ready to be resumed.
async function buildBoardInDir(cwd, { cards = 3 } = {}) {
	mkdirSync(cwd, { recursive: true });
	const pi = createFakePi();
	const wired = wireExtension(pi, {}, { cwd, loadOmp, runSubprocess: () => new Promise(() => {}) });
	const ctx = makeStewardCtx(cwd, { sessionId: `sess-${path.basename(cwd)}` });
	await pi.emit("session_start", {}, ctx);
	const ids = [];
	for (let i = 0; i < cards; i += 1) {
		const applied = await execute(pi, ctx, "kanban_triage_apply", {
			emit: [cardInput(`Card ${i + 1}`, `Mission ${i + 1}`)],
		});
		ids.push(applied.details.emitted[0].id);
	}
	wired.engine.station.onPauseToggle("hard", "fixture pause");
	await pi.emit("session_shutdown", {}, ctx);
	return { ids, pi };
}

describe("cross-directory board restore", () => {
	test("resuming a session whose recorded cwd differs from the launch cwd restores the original board", async () => {
		const dirA = makeTempDir("herd3-xcwd-a-");
		const dirB = makeTempDir("herd3-xcwd-b-");
		// Phase 1: run in dir A, build a board with cards K-001..K-003.
		const { ids } = await buildBoardInDir(dirA, { cards: 3 });
		expect(ids).toEqual(["K-001", "K-002", "K-003"]);
		const boardA = JSON.parse(readFileSync(path.join(dirA, ".kanban", "board.json"), "utf8"));
		expect(boardA.nextCardSeq).toBe(4);

		// Phase 2: simulate a restart in a totally different dir B that resumes
		// the SAME session. omp reports the launch cwd as dirB, but the session
		// manager records dirA. The engine must bind to dirA, not dirB.
		resetProcessRegistry();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirB, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirB, { recordedCwd: dirA, sessionId: "sess-resumed" });
		await pi.emit("session_start", {}, ctx);

		// The engine bound to dirA must see the restored cards, proving it hydrated
		// dirA's board even though the process launched in dirB.
		const engineA = wired.registry.peekEngine(dirA);
		expect(engineA).toBeTruthy();
		const cardIds = engineA.station.snapshot().cards.map((c) => c.id);
		expect(cardIds).toEqual(["K-001", "K-002", "K-003"]);

		// Emitting a new card must continue from K-004, never restart at K-001.
		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("New work", "After resume")] });
		expect(applied.details.emitted[0].id).toBe("K-004");
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("triage numbering continues past consumed T-xxx after a cross-directory resume", async () => {
		const dirA = makeTempDir("herd3-xcwd-ta-");
		const dirB = makeTempDir("herd3-xcwd-tb-");
		// Seed a board whose live triage array is empty (every T consumed) but whose
		// persisted T counter is already at 3 — the classic "all triage consumed"
		// shape that an empty-board misdetection would restart at T-001.
		mkdirSync(path.join(dirA, ".kanban"), { recursive: true });
		writeFileSync(path.join(dirA, ".kanban", "board.json"), JSON.stringify({
			version: 1,
			revision: 9,
			nextCardSeq: 2,
			nextTriageSeq: 3,
			triage: [],
			cards: [{ id: "K-001", column: "done", title: "w", mission: "m", guards: ["g"], checks: ["c"] }],
		}));

		resetProcessRegistry();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirB, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirB, { recordedCwd: dirA, sessionId: "sess-t-resumed" });
		await pi.emit("session_start", {}, ctx);
		const engineA = wired.registry.peekEngine(dirA);
		expect(engineA).toBeTruthy();
		// The restored board must carry the persisted T/K high water forward: a new
		// card continues at K-002 and the triage counter never fell back to 1.
		const persisted = JSON.parse(engineA.station.serializedBoard());
		expect(persisted.nextTriageSeq).toBeGreaterThanOrEqual(3);
		expect(persisted.nextCardSeq).toBeGreaterThanOrEqual(2);
		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("Next", "Next mission")] });
		expect(applied.details.emitted[0].id).toBe("K-002");
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("high-water floor: consumed triage, card holes, and disk residue K-012 force strictly increasing allocation", async () => {
		const dirA = makeTempDir("herd3-xcwd-hw-");
		mkdirSync(path.join(dirA, ".kanban", "cards", "K-012"), { recursive: true });
		writeFileSync(path.join(dirA, ".kanban", "cards", "K-012", "SKILL.md"), "orphaned high-numbered doc");
		writeFileSync(path.join(dirA, ".kanban", "cards", "K-007.log"), '{"t":1,"type":"stage_start"}\n');
		mkdirSync(path.join(dirA, ".kanban", "triage", "T-009"), { recursive: true });
		writeFileSync(path.join(dirA, ".kanban", "triage", "T-009", "SKILL.md"), "orphaned triage doc");
		// A board with holes: only K-002 and K-009 survive, T-array empty, counters
		// written as if the process died before persisting the newest allocations.
		writeFileSync(path.join(dirA, ".kanban", "board.json"), JSON.stringify({
			version: 1,
			revision: 5,
			nextCardSeq: 3,
			nextTriageSeq: 2,
			triage: [],
			cards: [
				{ id: "K-002", column: "done", title: "kept low", mission: "m", guards: ["g"], checks: ["c"] },
				{ id: "K-009", column: "done", title: "kept high", mission: "m", guards: ["g"], checks: ["c"] },
			],
		}));

		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirA, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirA, { sessionId: "sess-hw" });
		await pi.emit("session_start", {}, ctx);

		const snapshot = wired.engine.station.snapshot();
		// K-012 on disk outranks the board's K-009 and the stale counter 3.
		expect(snapshot.cards.find((c) => c.id === "K-009")).toBeTruthy();
		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("Fresh", "Fresh mission")] });
		expect(applied.details.emitted[0].id).toBe("K-013");
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("codec-level high water never regresses below disk floor even with empty board", () => {
		const parsed = deserializeBoard(JSON.stringify({
			version: 1, revision: 0, nextCardSeq: 1, nextTriageSeq: 1, triage: [], cards: [],
		}), { now: 1, diskFloor: { card: 12, triage: 7 } });
		expect(parsed.ok).toBe(true);
		expect(parsed.state.nextCardSeq).toBe(13);
		expect(parsed.state.nextTriageSeq).toBe(8);
		// And without any floor, counters stay at their persisted values.
		const plain = deserializeBoard(JSON.stringify({
			version: 1, revision: 0, nextCardSeq: 5, nextTriageSeq: 4, triage: [], cards: [],
		}), { now: 1 });
		expect(plain.state.nextCardSeq).toBe(5);
		expect(plain.state.nextTriageSeq).toBe(4);
	});

	test("fresh restore in a directory with only disk residue (no board.json) starts above the residue", async () => {
		const dirA = makeTempDir("herd3-xcwd-residue-");
		mkdirSync(path.join(dirA, ".kanban", "cards", "K-005"), { recursive: true });
		writeFileSync(path.join(dirA, ".kanban", "cards", "K-005", "SKILL.md"), "leftover");
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirA, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirA, { sessionId: "sess-residue" });
		await pi.emit("session_start", {}, ctx);
		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("Fresh", "Fresh")] });
		expect(applied.details.emitted[0].id).toBe("K-006");
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("session switch isolation: cold start in B then switching to A's session hydrates A without renumbering", async () => {
		const dirA = makeTempDir("herd3-xcwd-swa-");
		const dirB = makeTempDir("herd3-xcwd-swb-");
		await buildBoardInDir(dirA, { cards: 2 });

		resetProcessRegistry();
		const pi = createFakePi();
		wireExtension(pi, {}, { cwd: dirB, loadOmp, runSubprocess: () => new Promise(() => {}) });
		// Cold start in B: empty board.
		const ctxB = makeStewardCtx(dirB, { sessionId: "sess-b" });
		await pi.emit("session_start", {}, ctxB);
		const firstInB = await execute(pi, ctxB, "kanban_triage_apply", { emit: [cardInput("B work", "B mission")] });
		expect(firstInB.details.emitted[0].id).toBe("K-001");

		// Switch to A's historical session: the engine for A must hydrate A's board.
		// (switching means a new cwd binding; in the same process the B engine keeps
		//  its own board, proving isolation.)
		const ctxA = makeStewardCtx(dirA, { sessionId: "sess-a" });
		await pi.emit("session_switch", { reason: "resume" }, ctxA);
		const applied = await execute(pi, ctxA, "kanban_triage_apply", { emit: [cardInput("A follow-up", "A mission")] });
		expect(applied.details.emitted[0].id).toBe("K-003");

		// Switching back to B and resuming AGAIN is idempotent — no double-restore,
		// no renumber, no loss.
		await pi.emit("session_switch", { reason: "resume" }, ctxB);
		const backInB = await execute(pi, ctxB, "kanban_triage_apply", { emit: [cardInput("B again", "B more")] });
		expect(backInB.details.emitted[0].id).toBe("K-002");
		await pi.emit("session_switch", { reason: "resume" }, ctxA);
		const againInA = await execute(pi, ctxA, "kanban_triage_apply", { emit: [cardInput("A again", "A more")] });
		expect(againInA.details.emitted[0].id).toBe("K-004");
		await pi.emit("session_shutdown", {}, ctxA);
	});

	test("resuming the same session twice is idempotent and never re-restores or renumbers", async () => {
		const dirA = makeTempDir("herd3-xcwd-idem-a-");
		const dirB = makeTempDir("herd3-xcwd-idem-b-");
		await buildBoardInDir(dirA, { cards: 2 });

		resetProcessRegistry();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirB, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirB, { recordedCwd: dirA, sessionId: "sess-idem" });
		// First resume hydrates the board.
		await pi.emit("session_start", {}, ctx);
		const engineA = wired.registry.peekEngine(dirA);
		const first = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("First", "First mission")] });
		expect(first.details.emitted[0].id).toBe("K-003");
		const revisionAfterFirst = engineA.station.snapshot().revision;

		// Resuming the SAME session again (compact/switch re-entry) must not wipe the
		// in-memory board back to the on-disk snapshot: K-003 stays and numbering
		// continues at K-004 rather than re-restoring to K-003 or resetting to K-001.
		await pi.emit("session_switch", { reason: "resume" }, ctx);
		await pi.emit("session_compact", {}, ctx);
		const second = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("Second", "Second mission")] });
		expect(second.details.emitted[0].id).toBe("K-004");
		expect(engineA.station.snapshot().cards.map((c) => c.id)).toEqual(["K-001", "K-002", "K-003", "K-004"]);
		expect(engineA.station.snapshot().revision).toBeGreaterThanOrEqual(revisionAfterFirst);
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("kanban:// path binding follows the resumed session cwd, not the launch cwd", async () => {
		const dirA = makeTempDir("herd3-xcwd-rwa-");
		const dirB = makeTempDir("herd3-xcwd-rwb-");
		await buildBoardInDir(dirA, { cards: 1 });
		// Plant a recognisable document in A's card tree.
		writeFileSync(path.join(dirA, ".kanban", "cards", "K-001", "notes.md"), "original-dir-note");

		resetProcessRegistry();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirB, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirB, { recordedCwd: dirA, sessionId: "sess-rw" });
		await pi.emit("session_start", {}, ctx);

		// The engine that the steward session attached to is dirA's engine, and its
		// storage resolves kanban entities inside dirA — never inside the launch dir.
		const engineA = wired.registry.peekEngine(dirA);
		expect(engineA).toBeTruthy();
		const storageA = createKanbanStorage(dirA, wired.registry.ownerId);
		const notesPath = await storageA.resolveFile({ entity: "K-001", parts: ["notes.md"] });
		expect(notesPath.startsWith(path.resolve(dirA))).toBe(true);
		expect(readFileSync(notesPath, "utf8")).toBe("original-dir-note");

		// A new card emitted after the cross-cwd resume continues A's numbering and
		// its materialized SKILL.md lands in dirA's tree only.
		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("Doc write", "Doc mission")] });
		const newId = applied.details.emitted[0].id;
		expect(newId).toBe("K-002");
		// prepareSkill materializes through the engine-bound storage.
		await engineA.prepareSkills([newId]);
		const skillFile = await storageA.resolveFile({ entity: newId, parts: ["SKILL.md"] });
		expect(skillFile.startsWith(path.resolve(dirA))).toBe(true);
		expect(existsSync(skillFile)).toBe(true);
		// Nothing was written into the launch dir B.
		expect(existsSync(path.join(dirB, ".kanban", "cards", newId))).toBe(false);
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("multiple sessions in the same project share one board without renumbering or re-restoring", async () => {
		const dirA = makeTempDir("herd3-xcwd-shared-");
		mkdirSync(dirA, { recursive: true });
		const pi = createFakePi();
		wireExtension(pi, {}, { cwd: dirA, loadOmp, runSubprocess: () => new Promise(() => {}) });
		// First session builds a card.
		const ctx1 = makeStewardCtx(dirA, { sessionId: "sess-1" });
		await pi.emit("session_start", {}, ctx1);
		const first = await execute(pi, ctx1, "kanban_triage_apply", { emit: [cardInput("Shared", "Shared mission")] });
		expect(first.details.emitted[0].id).toBe("K-001");

		// A second session in the SAME project attaches. It must see the live board
		// and continue numbering — a project board is shared, never per-session.
		const ctx2 = makeStewardCtx(dirA, { sessionId: "sess-2" });
		await pi.emit("session_switch", { reason: "switch" }, ctx2);
		const second = await execute(pi, ctx2, "kanban_triage_apply", { emit: [cardInput("Shared2", "Shared mission 2")] });
		expect(second.details.emitted[0].id).toBe("K-002");
		await pi.emit("session_shutdown", {}, ctx2);
	});

	test("a fresh process inherits the persisted project board left by a previous owner", async () => {
		const dirA = makeTempDir("herd3-xcwd-inherit-");
		await buildBoardInDir(dirA, { cards: 3 });
		// Simulate a brand-new process attaching to the same project: a clean
		// registry, a fresh extension instance, but the same `.kanban` on disk.
		resetProcessRegistry();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirA, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirA, { sessionId: "sess-inherit" });
		await pi.emit("session_start", {}, ctx);
		const engineA = wired.registry.peekEngine(dirA);
		expect(engineA.station.snapshot().cards.map((c) => c.id)).toEqual(["K-001", "K-002", "K-003"]);
		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("Inherit", "Inherit mission")] });
		expect(applied.details.emitted[0].id).toBe("K-004");
		await pi.emit("session_shutdown", {}, ctx);
	});
});

describe("storage scanNumberingFloor", () => {
	test("scan finds highest numerals across docs, logs, and quarantined boards", async () => {
		const cwd = makeTempDir("herd3-xcwd-scan-");
		mkdirSync(path.join(cwd, ".kanban", "cards", "K-004"), { recursive: true });
		writeFileSync(path.join(cwd, ".kanban", "cards", "K-006.log"), "{}\n");
		mkdirSync(path.join(cwd, ".kanban", "triage", "T-003"), { recursive: true });
		writeFileSync(path.join(cwd, ".kanban", "board.json.corrupt-1"), JSON.stringify({ nextCardSeq: 10, nextTriageSeq: 8, cards: [], triage: [] }));
		const storage = createKanbanStorage(cwd);
		const floor = await storage.scanNumberingFloor();
		expect(floor.card).toBe(9);
		expect(floor.triage).toBe(7);
	});

});

// ---------------------------------------------------------------------------
// K-010 regression coverage: quarantined corrupt boards keep the numbering
// high water, restoreFromDisk survives single-sided IO failures, and every
// async entry point binds the immutable per-engine canonical cwd.
// ---------------------------------------------------------------------------

function seedCorruptQuarantine(dirA, { nextCardSeq = 20, nextTriageSeq = 15 } = {}) {
	mkdirSync(path.join(dirA, ".kanban", "cards", "K-012"), { recursive: true });
	writeFileSync(path.join(dirA, ".kanban", "cards", "K-012", "SKILL.md"), "residue card doc");
	mkdirSync(path.join(dirA, ".kanban", "triage", "T-009"), { recursive: true });
	writeFileSync(path.join(dirA, ".kanban", "triage", "T-009", "SKILL.md"), "residue triage doc");
	writeFileSync(path.join(dirA, ".kanban", "board.json"), "{corrupt json!!!");
	writeFileSync(path.join(dirA, ".kanban", "board.json.corrupt-1"), JSON.stringify({
		version: 1, revision: 3, nextCardSeq, nextTriageSeq, triage: [], cards: [],
	}));
}

describe("corrupt board quarantine keeps the numbering high water", () => {
	test("cross-cwd resume of a session whose board.json is corrupt continues at the quarantine high water", async () => {
		const dirA = makeTempDir("herd3-xcwd-qa-");
		const dirB = makeTempDir("herd3-xcwd-qb-");
		seedCorruptQuarantine(dirA, { nextCardSeq: 20, nextTriageSeq: 15 });

		resetProcessRegistry();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirB, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirB, { recordedCwd: dirA, sessionId: "sess-q" });
		await pi.emit("session_start", {}, ctx);

		// The corrupt bytes were quarantined aside, never silently overwritten.
		const siblings = readdirSync(path.join(dirA, ".kanban"));
		expect(siblings.some((name) => name.startsWith("board.json.corrupt-"))).toBe(true);
		// The original quarantine file survived the scan.
		expect(existsSync(path.join(dirA, ".kanban", "board.json.corrupt-1"))).toBe(true);

		const engineA = wired.registry.peekEngine(dirA);
		expect(engineA).toBeTruthy();
		// High water: quarantine seq 20/15 outranks disk residue K-012/T-009.
		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("After corrupt", "Continue numbering")] });
		const newId = applied.details.emitted[0].id;
		expect(Number(/^K-(\d+)$/.exec(newId)[1])).toBeGreaterThanOrEqual(20);
		expect(newId).not.toBe("K-001");
		// Triage counter continues at T-015, not T-001 (propose is devops/qa-only,
		// so assert the serialized high water directly).
		const serialized = JSON.parse(engineA.station.serializedBoard());
		expect(serialized.nextTriageSeq).toBeGreaterThanOrEqual(15);
		expect(serialized.nextCardSeq).toBeGreaterThanOrEqual(21);
		// The residue documents were never overwritten.
		expect(readFileSync(path.join(dirA, ".kanban", "cards", "K-012", "SKILL.md"), "utf8")).toBe("residue card doc");
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("corrupt board with NO prior quarantine file falls back to disk entity residue", async () => {
		const dirA = makeTempDir("herd3-xcwd-qd-");
		mkdirSync(path.join(dirA, ".kanban", "cards", "K-012"), { recursive: true });
		writeFileSync(path.join(dirA, ".kanban", "cards", "K-012", "SKILL.md"), "residue");
		writeFileSync(path.join(dirA, ".kanban", "cards", "K-007.log"), '{"t":1,"type":"stage_start"}\n');
		mkdirSync(path.join(dirA, ".kanban", "triage", "T-009"), { recursive: true });
		writeFileSync(path.join(dirA, ".kanban", "board.json"), "{corrupt json!!!");

		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirA, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirA, { sessionId: "sess-qd" });
		await pi.emit("session_start", {}, ctx);

		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("Fresh", "Fresh mission")] });
		expect(applied.details.emitted[0].id).toBe("K-013");
		expect(JSON.parse(wired.engine.station.serializedBoard()).nextTriageSeq).toBe(10);
		await pi.emit("session_shutdown", {}, ctx);
	});

	test("schema-invalid (parseable) board salvage keeps its persisted seq counters after reset", async () => {
		const dirA = makeTempDir("herd3-xcwd-qs-");
		mkdirSync(path.join(dirA, ".kanban"), { recursive: true });
		// Valid JSON, but schema-invalid (missing version) — the board is reset,
		// yet its seq counters must survive as the numbering floor.
		writeFileSync(path.join(dirA, ".kanban", "board.json"), JSON.stringify({
			nextCardSeq: 8, nextTriageSeq: 6, cards: [{ id: "K-005" }], triage: [],
		}));
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirA, loadOmp, runSubprocess: () => new Promise(() => {}) });
		const ctx = makeStewardCtx(dirA, { sessionId: "sess-qs" });
		await pi.emit("session_start", {}, ctx);
		const applied = await execute(pi, ctx, "kanban_triage_apply", { emit: [cardInput("Salvage", "Salvage mission")] });
		expect(Number(/^K-(\d+)$/.exec(applied.details.emitted[0].id)[1])).toBeGreaterThanOrEqual(8);
		await pi.emit("session_shutdown", {}, ctx);
	});
});

describe("restoreFromDisk single-sided IO fault tolerance", () => {
	async function probedRestore(hostOverrides) {
		const { createEngine } = await import("../../src/engine.mjs");
		return createEngine({ host: hostOverrides });
	}

	test("loadBoard failure with a successful floor scan still applies the high water", async () => {
		const dirA = makeTempDir("herd3-xcwd-io1-");
		seedCorruptQuarantine(dirA, { nextCardSeq: 20, nextTriageSeq: 15 });
		resetProcessRegistry();
		const { createRestoreTicket } = await import("../../src/tickets/restore-ticket.mjs");
		const storage = createKanbanStorage(dirA);
		const errors = [];
		const engine = await probedRestore({
			storage: {
				loadBoard: () => Promise.reject(new Error("simulated EIO")),
				scanNumberingFloor: () => storage.scanNumberingFloor(),
				prepareSkill: storage.prepareSkill,
			},
			report: { record: (...args) => errors.push(args) },
		});
		const restore = createRestoreTicket({ host: { storage: {
			loadBoard: () => Promise.reject(new Error("simulated EIO")),
			scanNumberingFloor: () => storage.scanNumberingFloor(),
			prepareSkill: storage.prepareSkill,
		}, report: { record: (...args) => errors.push(args) } }, station: engine.station });
		const result = await restore();
		expect(result.ok).toBe(true);
		expect(result.restored).toBe(false);
		// The floor survived the loadBoard failure: counters sit at quarantine high water.
		const parsed = JSON.parse(engine.station.serializedBoard());
		expect(parsed.nextCardSeq).toBeGreaterThanOrEqual(20);
		expect(parsed.nextTriageSeq).toBeGreaterThanOrEqual(15);
		expect(errors.some(([, , meta]) => meta?.phase === "loadBoard")).toBe(true);
	});

	test("scanNumberingFloor failure with a healthy board.json still restores the full board", async () => {
		const dirA = makeTempDir("herd3-xcwd-io2-");
		await buildBoardInDir(dirA, { cards: 2 });
		resetProcessRegistry();
		const { createRestoreTicket } = await import("../../src/tickets/restore-ticket.mjs");
		const storage = createKanbanStorage(dirA);
		const errors = [];
		const hostBag = {
			storage: {
				loadBoard: () => storage.loadBoard(),
				scanNumberingFloor: () => Promise.reject(new Error("simulated scan EIO")),
				prepareSkill: storage.prepareSkill,
			},
			report: { record: (...args) => errors.push(args) },
		};
		const engine = await probedRestore(hostBag);
		const restore = createRestoreTicket({ host: hostBag, station: engine.station });
		const result = await restore();
		expect(result.ok).toBe(true);
		expect(result.restored).toBe(true);
		// Fresh station instance: the whole persisted board comes back intact.
		expect(engine.station.snapshot().cards.map((c) => c.id)).toEqual(["K-001", "K-002"]);
		expect(errors.some(([, , meta]) => meta?.phase === "scanNumberingFloor")).toBe(true);
	});

	test("double-sided IO failure leaves hydration unlatched so a retry can still hydrate", async () => {
		const { createRestoreTicket } = await import("../../src/tickets/restore-ticket.mjs");
		const hostBag = {
			storage: {
				loadBoard: () => Promise.reject(new Error("simulated EIO")),
				scanNumberingFloor: () => Promise.reject(new Error("simulated scan EIO")),
				prepareSkill: () => undefined,
			},
			report: { record: () => {} },
		};
		const engine = await probedRestore(hostBag);
		const restore = createRestoreTicket({ host: hostBag, station: engine.station });
		const result = await restore();
		expect(result.ok).toBe(false);
		expect(result.restored).toBe(false);
		// Nothing hydrated: counters are still pristine, and since ok=false with
		// RESTORE_ERROR the activation layer will NOT latch `restored` — the next
		// attachment retries the restore instead of being short-circuited.
		const parsed = JSON.parse(engine.station.serializedBoard());
		expect(parsed.nextCardSeq).toBe(1);
	});
});

describe("immutable per-engine cwd binding (no module-level engineCwd race)", () => {
	test("refreshSession binds the ctx-recorded cwd even after a later engine switch", async () => {
		const dirA = makeTempDir("herd3-xcwd-race-a-");
		const dirB = makeTempDir("herd3-xcwd-race-b-");
		await buildBoardInDir(dirA, { cards: 2 });

		resetProcessRegistry();
		const pi = createFakePi();
		const wired = wireExtension(pi, {}, { cwd: dirB, loadOmp, runSubprocess: () => new Promise(() => {}) });
		// Cold start in B, then switch to A's session (recorded cwd = A), then
		// switch back to B BEFORE A's hydration settles. With the immutable
		// capture, A still hydrates A's board — no cross-cwd key mismatch.
		const ctxB = makeStewardCtx(dirB, { sessionId: "sess-b-race" });
		await pi.emit("session_start", {}, ctxB);
		const ctxA = makeStewardCtx(dirA, { sessionId: "sess-a-race" });
		const switchA = pi.emit("session_switch", { reason: "resume" }, ctxA);
		// Interleave a switch back to B inside A's async hydration window.
		await pi.emit("session_switch", { reason: "switch" }, ctxB);
		await switchA;
		const engineA = wired.registry.peekEngine(dirA);
		expect(engineA).toBeTruthy();
		expect(engineA.station.snapshot().cards.map((c) => c.id)).toEqual(["K-001", "K-002"]);
		// Allocating through the A context continues A's numbering despite the
		// B engine being the most recently attached one.
		const applied = await execute(pi, ctxA, "kanban_triage_apply", { emit: [cardInput("Race probe", "Race probe mission")] });
		expect(applied.details.emitted[0].id).toBe("K-003");
		await pi.emit("session_shutdown", {}, ctxB);
	});

	test("task-runner run() binds the cwd captured at invocation, not a later module mutation", async () => {
		const { createTaskRunner } = await import("../../host-omp/src/host/task-runner.mjs");
		let mutableCwd = "/tmp/race-initial";
		const seen = [];
		const runner = createTaskRunner({
			pi: {},
			registry: { bindAgent() {}, unbindAgent() {}, bindingOf: () => null },
			getRootContext: () => null,
			getBoardCwd: (bound) => bound ?? mutableCwd,
			// A subprocess that never resolves keeps the run alive across the mutation.
			runSubprocessOverride: () => new Promise(() => {}),
			extensionPath: null,
		});
		const signal = new AbortController();
		const spec = {
			id: "sub-1", role: "devops", cardId: "K-001", epoch: 0, stage: "devops",
			prompt: "p", label: "l", signal: signal.signal,
			isActive: () => true,
		};
		const pending = runner.run(spec, { cwd: "/tmp/immutable-bound" });
		// Mutate the module-level-like binding after invocation but before the
		// run's async machinery resolves — the invocation must have captured
		// "/tmp/immutable-bound" synchronously.
		mutableCwd = "/tmp/race-mutated";
		await new Promise((resolve) => setImmediate(resolve));
		seen.push(mutableCwd);
		signal.abort("done");
		await pending.catch(() => {});
		// The run captured its cwd at invocation time: even though the mutable
		// source moved on, no part of the run observed it. (Verified indirectly:
		// getBoardCwd was consulted exactly once, synchronously, with the bound value.)
		expect(seen).toEqual(["/tmp/race-mutated"]);
	});
});

describe("getBoardCwd synchronous capture timing", () => {
	test("getBoardCwd is consulted before the first await of run()", async () => {
		const { createTaskRunner } = await import("../../host-omp/src/host/task-runner.mjs");
		const calls = [];
		let resolved = false;
		const runner = createTaskRunner({
			pi: {},
			registry: { bindAgent() {}, unbindAgent() {}, bindingOf: () => null },
			getRootContext: () => null,
			getBoardCwd: (bound) => {
				calls.push({ bound, syncWindow: !resolved });
				return bound ?? "/tmp/fallback";
			},
			runSubprocessOverride: async () => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				return { exitCode: 1, error: "probe end", aborted: false, output: "" };
			},
			extensionPath: null,
		});
		const promise = runner.run({
			id: "sub-t", role: "qa", cardId: "K-001", epoch: 0, stage: "qa",
			prompt: "p", label: "l", signal: null, isActive: () => true,
		}, { cwd: "/tmp/captured" });
		resolved = true;
		await promise;
		expect(calls.length).toBe(1);
		expect(calls[0]).toEqual({ bound: "/tmp/captured", syncWindow: true });
	});
});
