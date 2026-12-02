#!/usr/bin/env bun
/**
 * Real-host smoke for host-omp seams.
 *
 * Reads an omp checkout (OMP_HOST) and verifies the APIs host-omp relies on still
 * exist: tool inventory and native registry lookup, steward wake
 * (sendUserMessage), task execution (runSubprocess), and queue handles
 * (clearAllQueues/clearQueue). Then loads the extension against a fake `pi`
 * and checks tool registration, lock wrapping, and kanban commands.
 *
 * Exit: 0 on PASS (or SKIP when the omp checkout is absent), 1 on any FAIL.
 * OMP_SMOKE_STRICT=1 turns the absent-host SKIP into a FAIL.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = resolve(process.env.OMP_HOST ?? "/home/kunweiz/Desktop/vibe/oh-my-pi");
const STRICT = process.env.OMP_SMOKE_STRICT === "1";
const SRC = join(HOST, "packages/coding-agent/src");

const results = [];

async function check(name, run) {
	try {
		await run();
		results.push({ name, status: "PASS" });
	} catch (error) {
		results.push({ name, status: "FAIL", note: error?.message ?? String(error) });
	}
}

function skip(name, reason) {
	results.push({ name, status: "SKIP", note: reason });
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

function report() {
	let failed = 0;
	for (const r of results) {
		if (r.status === "FAIL") failed += 1;
		console.log(`${r.status} ${r.name}${r.note ? ` - ${r.note}` : ""}`);
	}
	console.log(`\n${results.filter((r) => r.status === "PASS").length}/${results.length} checks passed`);
	process.exit(failed === 0 ? 0 : 1);
}

function readIfExists(rel) {
	const file = join(SRC, rel);
	return existsSync(file) ? readFileSync(file, "utf8") : null;
}

if (!existsSync(SRC)) {
	if (STRICT) {
		results.push({ name: "omp host present", status: "FAIL", note: `missing ${SRC} (OMP_SMOKE_STRICT=1)` });
	} else {
		skip("omp host present", `no omp checkout at ${HOST}; set OMP_HOST to run`);
	}
	report();
}

// ---- Host seams (source-level) ----------------------------------------------
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const extTypes = stripComments(readIfExists("extensibility/extensions/types.ts") ?? "");
for (const [seam, hint] of [
	["getAllTools", "live tool inventory"],
	["registerTool", "Kanban action registration"],
	["setActiveTools", "role tool gate"],
	["sendUserMessage", "steward wake"],
]) {
	await check(`host exposes pi.${seam} (${hint})`, () => {
		assert(extTypes.includes(seam), `${seam} not found in extension types`);
	});
}

await check("host exposes runSubprocess (task execution)", () => {
	const executor = readIfExists("task/executor.ts");
	assert(executor !== null, "task/executor.ts missing");
	assert(/export\s+(async\s+)?function\s+runSubprocess/.test(executor), "runSubprocess export missing");
});

await check("host exposes queue clear handles", () => {
	const session = stripComments(readIfExists("session/agent-session.ts") ?? "");
	assert(session.includes("clearQueue"), "AgentSession.clearQueue missing");
	assert(session.includes("clearAllQueues"), "agent.clearAllQueues not referenced by AgentSession");
});

// ---- Extension load against a fake pi ---------------------------------------
function fakePi() {
	const tools = new Map([
		...["edit", "bash", "read"].map((name) => [name, { name, description: name, execute: () => name, parameters: { type: "object" } }]),
	]);
	const handlers = new Map();
	const commands = new Map();
	return {
		tools,
		handlers,
		commands,
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		registerTool(def) {
			tools.set(def.name, def);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		getAllTools: () => [...tools.values()],
		setActiveTools() {},
		async sendUserMessage() {},
		events: { on: () => () => {}, off() {}, emit() {} },
	};
}

const pi = fakePi();
let activated = null;
await check("extension wiring activates", async () => {
	const { wireExtension } = await import(join(ROOT, "host-omp/src/activation/index.mjs"));
	activated = wireExtension(pi, {});
	assert(activated, "wireExtension returned nothing");
});

await check("kanban tools register", () => {
	for (const name of ["kanban_triage_apply", "kanban_cancel", "kanban_propose", "kanban_finish", "kanban_verdict"]) {
		assert(pi.tools.has(name), `${name} not registered`);
	}
});

await check("hooks bind to host events", () => {
	for (const event of ["session_start", "tool_call", "message_end", "agent_end"]) {
		assert((pi.handlers.get(event) ?? []).length > 0, `no handler for ${event}`);
	}
});

await check("kanban commands register", () => {
	for (const name of ["kanban", "kanban-pause", "kanban-stop", "kanban-resume", "kanban-diag"]) {
		assert(pi.commands.has(name), `/${name} missing`);
	}
});

await check("DevOps locks native writes and leaves bash untouched", async () => {
	const { getProcessRegistry } = await import(join(ROOT, "host-omp/src/host/process-registry.mjs"));
	getProcessRegistry().bindAgent("smoke-devops", { role: "devops", cardId: "K-1", epoch: 1, onTerminal: () => {} });
	const ctx = { cwd: ROOT, hasUI: false, agent: { id: "smoke-devops" }, session: { getToolByName: (name) => pi.tools.get(name) } };
	const originals = new Map([...pi.tools].map(([name, tool]) => [name, { tool, execute: tool.execute }]));
	for (const fn of pi.handlers.get("session_start") ?? []) await fn({}, ctx);
	for (const name of ["edit", "read"]) {
		assert(pi.tools.get(name) === originals.get(name).tool && pi.tools.get(name).execute !== originals.get(name).execute, `${name} was not wrapped in place`);
	}
	assert(pi.tools.get("bash").execute === originals.get("bash").execute, "bash was wrapped");
	const board = await pi.tools.get("read").execute("smoke", { path: "kanban://" });
	assert(board.content[0].text.startsWith("# Kanban"), "virtual board read failed");
	for (const fn of pi.handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	getProcessRegistry().unbindAgent("smoke-devops");
});

report();
