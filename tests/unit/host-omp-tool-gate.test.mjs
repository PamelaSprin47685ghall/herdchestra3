import { expect, test } from "bun:test";
import { installToolGate } from "../../host-omp/src/host/tool-gate.mjs";

const inventory = ["todo", "bash", "eval", "task", "read", "edit", "write", "goal", "todo_dispatch", "todo_side"];

function start(role, { live = true } = {}) {
	const handlers = new Map();
	const extensionSelections = [];
	const sessionSelections = [];
	const sessionManager = {};
	let active = [...inventory];
	class AgentSession {
		sessionManager = sessionManager;
		getAllToolInfos() {
			return inventory.map((name) => ({ name }));
		}
		async setActiveToolsByName(names) {
			expect(this).toBe(session);
			sessionSelections.push(names);
			active = names;
		}
	}
	const session = live ? new AgentSession() : null;
	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		getAllTools: () => session?.getAllToolInfos() ?? inventory.map((name) => ({ name })),
		getActiveTools: () => active,
		async setActiveTools(names) {
			extensionSelections.push(names);
			active = names;
		},
	};
	const ctx = { sessionManager, cwd: "/tmp" };
	installToolGate({
		pi,
		roleOf: () => ({ role, epoch: 1, workerId: role === "worker" ? "W-001" : null }),
		writeQueue: { serializeWrite: (_n, _a, _c, run) => run() },
		protocolFor: () => ({}),
		loadOmp: async () => ({ AgentSession }),
	});
	return { handlers, ctx, pi, extensionSelections, sessionSelections };
}

for (const [role, allowed, forbidden] of [
	["worker", ["bash", "eval", "read", "edit", "write", "goal", "todo_side"], ["todo", "task", "todo_dispatch"]],
	["steward", ["read", "edit", "write", "todo_dispatch"], ["todo", "goal", "bash", "eval", "task", "todo_side"]],
]) {
	test(`${role} blacklists built-in todo and enforces exact role tool gate`, async () => {
		const { handlers, ctx, pi, extensionSelections, sessionSelections } = start(role);
		await handlers.get("session_start")({}, ctx);
		expect(pi.getActiveTools()).toEqual(allowed);
		expect(sessionSelections).toEqual(role === "steward" ? [] : [allowed]);
		expect(extensionSelections).toEqual(role === "steward" ? [allowed] : []);
		for (const name of forbidden) {
			expect(await handlers.get("tool_call")({ toolName: name, input: { path: "todo://T-001/value" } }, ctx)).toMatchObject({
				block: true,
			});
		}
	});
}

test("worker tool selection falls back to extension API without a live session", async () => {
	const { handlers, ctx, pi, extensionSelections, sessionSelections } = start("worker", { live: false });
	await handlers.get("session_start")({}, ctx);
	expect(pi.getActiveTools()).toEqual(["bash", "eval", "read", "edit", "write", "goal", "todo_side"]);
	expect(extensionSelections).toEqual([pi.getActiveTools()]);
	expect(sessionSelections).toEqual([]);
});
