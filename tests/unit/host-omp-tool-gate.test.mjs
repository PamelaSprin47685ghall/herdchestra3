import { expect, test } from "bun:test";
import { installToolGate } from "../../host-omp/src/host/tool-gate.mjs";

const inventory = ["todo", "bash", "eval", "task", "edit", "kanban_finish", "kanban_verdict"];

function start(role, { live = true } = {}) {
	const handlers = new Map();
	const extensionSelections = [];
	const sessionSelections = [];
	const sessionManager = {};
	let active = role === "steward" ? inventory : inventory.filter((name) => name !== "todo");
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
			active = role === "steward" || !live ? names : names.filter((name) => name !== "todo");
		},
	};
	const ctx = { sessionManager };
	installToolGate({ pi, roleOf: () => ({ role }), loadOmp: async () => ({ AgentSession }) });
	return { handlers, ctx, pi, extensionSelections, sessionSelections };
}

for (const [role, allowed, forbidden] of [
	["devops", ["todo", "bash", "eval", "edit", "kanban_finish"], ["task", "kanban_verdict"]],
	["qa", ["todo", "bash", "eval", "kanban_verdict"], ["task", "edit", "kanban_finish"]],
	["steward", ["todo", "edit"], ["bash", "eval", "task", "kanban_finish", "kanban_verdict"]],
]) {
	test(`${role} retains todo with its role blacklist and the correct activation path`, async () => {
		const { handlers, ctx, pi, extensionSelections, sessionSelections } = start(role);
		await handlers.get("session_start")({}, ctx);
		expect(pi.getActiveTools()).toEqual(allowed);
		expect(sessionSelections).toEqual(role === "steward" ? [] : [allowed]);
		expect(extensionSelections).toEqual(role === "steward" ? [allowed] : []);
		for (const name of forbidden) {
			expect(await handlers.get("tool_call")({ toolName: name, input: {} }, ctx)).toMatchObject({ block: true });
		}
	});
}

test("task tool selection falls back to the extension API without a live session", async () => {
	const { handlers, ctx, pi, extensionSelections, sessionSelections } = start("qa", { live: false });
	await handlers.get("session_start")({}, ctx);
	expect(pi.getActiveTools()).toEqual(["todo", "bash", "eval", "kanban_verdict"]);
	expect(extensionSelections).toEqual([pi.getActiveTools()]);
	expect(sessionSelections).toEqual([]);
});
