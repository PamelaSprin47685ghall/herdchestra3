import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { wireExtension } from "../../host-omp/src/activation/index.mjs";
import { wireHostDiagnosis } from "../../host-omp/src/activation/diagnosis.mjs";
import { reset as resetDiag, snapshot } from "../../host-omp/src/host/diagnostics.mjs";
import { resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createKanbanStorage } from "../../host-omp/src/host/storage.mjs";
import { StatusMode, loadOmp } from "./host-status-fixture.mjs";

const dirs = [];
const tmp = () => {
	const d = mkdtempSync(path.join(os.tmpdir(), "herd3-res-"));
	dirs.push(d);
	return d;
};
afterEach(() => {
	resetProcessRegistry();
	resetDiag();
	while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

function pi(extra = {}) {
	const handlers = new Map();
	return {
		handlers,
		on(e, fn) {
			if (!handlers.has(e)) handlers.set(e, []);
			handlers.get(e).push(fn);
		},
		async emit(e, payload, ctx) {
			for (const fn of handlers.get(e) ?? []) await fn(payload, ctx);
		},
		registerTool() {},
		registerCommand() {},
		setActiveTools() {},
		getAllTools: () => [],
		...extra,
	};
}

describe("tool-gate diagnostic", () => {
	test("missing inventory is diagnosed and local Steward reads still fail closed", async () => {
		const host = pi({ getAllTools: undefined });
		const cwd = tmp();
		wireExtension(host, {}, { cwd, loadOmp });
		const ctx = { cwd, agent: { id: "main" } };
		await host.emit("session_start", {}, ctx);
		const gate = host.handlers.get("tool_call")[0];
		expect((await gate({ toolName: "read", input: { path: "local.txt" } }, ctx)).block).toBe(true);
		const rec = snapshot().find((r) => r.domain === "tool-gate");
		expect(rec).toBeTruthy();
		expect(JSON.stringify(rec)).toContain("getAllTools");
		await host.emit("session_shutdown", {}, ctx);
	});
});

describe("host seam diagnosis", () => {
	test("dedups per sessionManager and names missing seams", async () => {
		const host = pi();
		wireHostDiagnosis(host, { roleOf: () => ({ role: "steward" }), hasRunner: () => false });
		const notes = [];
		const sm = {};
		const ctx = { sessionManager: sm, ui: { notify: (t, l) => notes.push([t, l]) } };
		for (let i = 0; i < 3; i++) await host.emit("session_start", {}, ctx);
		expect(notes.length).toBe(1);
		expect(notes[0][1]).toBe("error");
		expect(notes[0][0]).toContain("sendUserMessage");
		expect(notes[0][0]).toContain("runSubprocess");
		await host.emit("session_start", {}, { sessionManager: {}, ui: { notify: (t, l) => notes.push([t, l]) } });
		expect(notes.length).toBe(2);
		expect(snapshot().some((r) => r.domain === "host-seam")).toBe(true);
	});

	test("healthy host emits nothing", async () => {
		const host = pi({ sendUserMessage() {} });
		wireHostDiagnosis(host, { roleOf: () => ({ role: "steward" }), hasRunner: () => true });
		const notes = [];
		await host.emit("session_start", {}, { sessionManager: {}, ui: { notify: (t) => notes.push(t) } });
		expect(notes).toEqual([]);
	});
});

describe("corrupt board quarantine", () => {
	test("storage renames with collision safety and bytes intact", async () => {
		const cwd = tmp();
		const storage = createKanbanStorage(cwd);
		mkdirSync(storage.paths.dir, { recursive: true });
		writeFileSync(storage.paths.boardFile, "{not json");
		const first = await storage.quarantineBoard(42);
		writeFileSync(storage.paths.boardFile, "second");
		const second = await storage.quarantineBoard(42);
		expect(first.endsWith("board.json.corrupt-42")).toBe(true);
		expect(second).not.toBe(first);
		expect(readFileSync(first, "utf8")).toBe("{not json");
		expect(existsSync(storage.paths.boardFile)).toBe(false);
		expect(await storage.quarantineBoard(43)).toBeNull();
	});

	for (const [label, bytes] of [
		["invalid JSON", "{broken"],
		["schema-invalid JSON", JSON.stringify({ version: 999, triage: [], cards: [] })],
	]) {
		test(`session_start quarantines ${label} and a later save is fresh`, async () => {
			const cwd = tmp();
			mkdirSync(path.join(cwd, ".kanban"));
			writeFileSync(path.join(cwd, ".kanban", "board.json"), bytes);
			const host = pi({ sendUserMessage() {} });
			const wired = wireExtension(host, {}, { cwd, runSubprocess: async () => ({}) });
			await host.emit("session_start", {}, { cwd, hasUI: false, sessionManager: {}, agent: { id: "main" } });
			const names = readdirSync(path.join(cwd, ".kanban"));
			const q = names.find((n) => n.startsWith("board.json.corrupt-"));
			expect(q).toBeTruthy();
			expect(readFileSync(path.join(cwd, ".kanban", q), "utf8")).toBe(bytes);
			expect(snapshot().some((r) => r.domain === "restore")).toBe(true);
			await createKanbanStorage(cwd).saveBoard('{"fresh":true}');
			expect(readFileSync(path.join(cwd, ".kanban", "board.json"), "utf8")).toBe('{"fresh":true}');
			expect(readFileSync(path.join(cwd, ".kanban", q), "utf8")).toBe(bytes);
			expect(wired.engine).toBeTruthy();
		});
	}

	test("legacy card timeout restores without quarantine", async () => {
		const cwd = tmp();
		mkdirSync(path.join(cwd, ".kanban"));
		writeFileSync(path.join(cwd, ".kanban", "board.json"), JSON.stringify({
			version: 1, triage: [], cards: [], limits: { cardTimeoutMs: 900000 },
		}));
		const host = pi({ sendUserMessage() {} });
		wireExtension(host, {}, { cwd, runSubprocess: async () => ({}) });
		await host.emit("session_start", {}, { cwd, hasUI: false, sessionManager: {}, agent: { id: "main" } });
		expect(readdirSync(path.join(cwd, ".kanban")).some((n) => n.includes("corrupt"))).toBe(false);
		expect(snapshot().some((r) => r.domain === "restore")).toBe(false);
	});

	test("missing board.json is a clean fresh start with no quarantine", async () => {
		const cwd = tmp();
		const host = pi({ sendUserMessage() {} });
		wireExtension(host, {}, { cwd, runSubprocess: async () => ({}) });
		await host.emit("session_start", {}, { cwd, hasUI: false, sessionManager: {}, agent: { id: "main" } });
		const kdir = path.join(cwd, ".kanban");
		const names = existsSync(kdir) ? readdirSync(kdir) : [];
		expect(names.some((n) => n.includes("corrupt"))).toBe(false);
	});
});

describe("message_end usage routing", () => {
	test("committed root usage updates the native widget and switching resets it", async () => {
		const cwd = tmp();
		const host = pi({ sendUserMessage() {} });
		wireExtension(host, {}, { cwd, loadOmp, runSubprocess: async () => ({}) });
		const mode = new StatusMode();
		let branch = [];
		const uiCtx = { cwd, hasUI: true, sessionManager: { getBranch: () => branch }, agent: { id: "main" }, ui: mode.ui, session: { goalRuntime: { buildContinuationPrompt() {} } } };
		await host.emit("session_start", {}, uiCtx);
		const message = { role: "assistant", usage: { input: 2000, output: 500, cacheRead: 800, cost: { total: 0.25 } } };
		branch.push({ type: "message", message });
		await host.emit("message_end", { message }, uiCtx);
		const line = mode.lines.get("herd");
		for (const value of ["Kanban", "Δ: 2.8k", "28.6%", "¥𝟬.𝟮𝟱𝟬"]) expect(line).toContain(value);
		branch = [];
		await host.emit("session_switch", {}, uiCtx);
		expect(mode.lines.get("herd")).toContain("Σ: 0.0k");
		await host.emit("session_shutdown", {}, uiCtx);
		expect(mode.lines.size).toBe(0);
	});
});
