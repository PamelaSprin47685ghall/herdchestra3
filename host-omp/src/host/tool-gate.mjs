// Keep OMP's native tool objects and presenters; change only dispatch and role metadata.
import { record } from "./diagnostics.mjs";
import { documentDenial, documentDescription, documentError, documentParameters, executeDocument, virtualPath } from "./kanban-protocol.mjs";
import { isWriteTool } from "./write-serialization.mjs";

const BLACKLIST = {
	steward: new Set([
		"bash", "eval", "debug", "glob", "grep", "find", "lsp", "ast_grep", "ast_edit", "apply_patch", "security_scan",
		"github", "gitlab", "web_search", "task", "wait", "checkpoint", "rewind", "manage_skill", "memory_edit",
		"retain", "recall", "reflect", "learn", "kanban_propose", "kanban_finish", "kanban_verdict",
	]),
	devops: new Set(["task", "kanban_triage_apply", "kanban_cancel", "kanban_resurrect", "kanban_verdict"]),
	qa: new Set(["edit", "write", "ast_edit", "apply_patch", "manage_skill", "task", "kanban_triage_apply", "kanban_cancel", "kanban_resurrect", "kanban_finish"]),
};

// Like the goal guard, associate the extension context and the live AgentSession
// by sessionManager. OMP's getAllTools synchronously calls getAllToolInfos on
// that session in every mode, even before the first turn or for disabled tools.
function captureInventory(pi, ctx, AgentSession) {
	let session = ctx?.session;
	const proto = AgentSession?.prototype;
	const original = proto?.getAllToolInfos;
	if (session?.getToolByName || Array.isArray(ctx?.agent?.state?.tools) || !ctx?.sessionManager || typeof original !== "function") {
		return { infos: pi.getAllTools(), session };
	}
	proto.getAllToolInfos = function (...args) {
		if (this.sessionManager === ctx.sessionManager) session = this;
		return original.apply(this, args);
	};
	try {
		return { infos: pi.getAllTools(), session };
	} finally {
		proto.getAllToolInfos = original;
	}
}

function replace(object, key, descriptor, restore) {
	const original = Object.getOwnPropertyDescriptor(object, key);
	Object.defineProperty(object, key, { configurable: true, enumerable: original?.enumerable, ...descriptor });
	restore.push(() => {
		if (original) Object.defineProperty(object, key, original);
		else delete object[key];
	});
}

export function installToolGate({ pi, roleOf, writeQueue, protocolFor, onAgent, onDevOpsContract, loadOmp = () => import("@oh-my-pi/pi-coding-agent") }) {
	const originals = new WeakMap();
	const wrapped = new Set();
	let runtime;
	let lastSelection;
	let lastActive = [];
	let diagnosed = false;

	function wrap(live, ctx, session, role) {
		const name = live.name;
		const description = documentDescription(role, name);
		if (!description && !isWriteTool(name)) return false;
		if (originals.has(live)) return false;
		// The OMP registry object is an ExtensionToolWrapper. Put protocol and
		// locks underneath its approvals, event hooks, and preflight/postflight.
		const target = session?.extensionRunner && live.runner === session.extensionRunner ? live.tool : live;
		const execute = target.execute;
		if (typeof execute !== "function") return false;
		const restore = [];
		try {
			replace(target, "execute", { writable: true, value: function (id, params, signal, onUpdate, toolCtx) {
				const uri = virtualPath(name, params);
				const reason = documentDenial(role, name, uri);
				if (reason || BLACKLIST[role]?.has(name)) return documentError(reason ?? `${role} cannot call ${name}.`);
				if (uri) return executeDocument(protocolFor(ctx), role, name, uri, params);
				const invoke = () => execute.call(this, id, params, signal, onUpdate, toolCtx);
				if (isWriteTool(name)) return writeQueue.serializeWrite(name, params, ctx.cwd, invoke, signal);
				return invoke();
			} }, restore);
			if (description) {
				const nativeDescription = Object.getOwnPropertyDescriptor(live, "description")?.get;
				const originalDescription = role !== "steward" && !nativeDescription ? live.description : undefined;
				const nativeParameters = Object.getOwnPropertyDescriptor(live, "parameters")?.get;
				const originalParameters = nativeParameters ? undefined : live.parameters;
				let lastSchema;
				let schema;
				replace(live, "description", { get() {
					if (role === "steward") return description;
					return `${nativeDescription?.call(this) ?? originalDescription ?? ""}\n\n${description}`;
				} }, restore);
				replace(live, "parameters", { get() {
					const source = role === "steward" ? undefined : nativeParameters?.call(this) ?? originalParameters;
					if (!schema || source !== lastSchema) {
						schema = documentParameters(role, name, source);
						lastSchema = source;
					}
					return schema;
				} }, restore);
				if (role === "steward" && name === "edit") {
					// Hashline and other native edit grammars cannot express the virtual
					// document's exact-text JSON edit. Leave renderers and approval intact.
					for (const key of ["customFormat", "customWireName", "openArgStream", "examples"]) {
						if (key in live) replace(live, key, { value: undefined }, restore);
					}
				}
			}
		} catch (error) {
			for (const undo of restore.reverse()) undo();
			throw error;
		}
		originals.set(live, restore);
		wrapped.add(live);
		return true;
	}

	async function syncRoleTools(ctx, checkContract = false) {
		const { role, preserveTools } = roleOf(ctx);
		const instrumented = new Set();
		if (!BLACKLIST[role]) return instrumented;
		try {
			if (typeof pi.getAllTools !== "function" || typeof pi.setActiveTools !== "function") throw new Error("Host lacks pi.getAllTools or pi.setActiveTools.");
			if (!runtime && !ctx?.session?.getToolByName && !Array.isArray(ctx?.agent?.state?.tools)) runtime = pi.pi ? Promise.resolve(pi.pi) : loadOmp().catch(() => ({}));
			const { infos, session } = captureInventory(pi, ctx, runtime && (await runtime).AgentSession);
			const agent = session?.agent ?? ctx?.agent;
			onAgent?.(ctx, agent);
			const preserved = preserveTools ? new Set(session?.getEnabledToolNames?.() ?? pi.getActiveTools()) : null;
			const next = [];
			let changed = false;
			for (const { name, sourceInfo } of infos) {
				if (!BLACKLIST[role].has(name) && (!preserved || preserved.has(name))) next.push(name);
				if (sourceInfo && sourceInfo.source !== "builtin") continue;
				const tool = session?.getToolByName?.(name) ?? agent?.state?.tools?.find((entry) => entry.name === name);
				if (tool) {
					changed = wrap(tool, ctx, session, role) || changed;
					if (originals.has(tool)) instrumented.add(name);
				}
			}
			if (preserved) {
				const available = new Set(next);
				next.length = 0;
				for (const name of preserved) if (available.has(name)) next.push(name);
			}
			const active = pi.getActiveTools?.();
			const selectionDrifted = active && (active.some((name) => BLACKLIST[role].has(name)) || lastActive.some((name) => !active.includes(name)));
			const selection = next.join("\0");
			if (changed || selection !== lastSelection || selectionDrifted) {
				// OMP's task extension API filters out todo without prewalk. The live
				// session can apply our already role-filtered inventory directly.
				if (role !== "steward" && typeof session?.setActiveToolsByName === "function") {
					await session.setActiveToolsByName(next);
				} else {
					await pi.setActiveTools(next);
				}
				lastSelection = selection;
				lastActive = pi.getActiveTools?.() ?? [];
			}
			if (checkContract && role === "devops") {
				const activeTools = new Set(session?.getEnabledToolNames?.() ?? pi.getActiveTools?.());
				const tools = pi.getAllTools().filter(({ name }) => activeTools.has(name));
				onDevOpsContract?.(ctx, tools, session);
			}
			return instrumented;
		} catch (error) {
			if (!diagnosed) record("tool-gate", error, { role });
			diagnosed = true;
			return instrumented;
		}
	}

	pi.on("session_start", async (_event, ctx) => { await syncRoleTools(ctx); });
	pi.on("before_agent_start", async (_event, ctx) => { await syncRoleTools(ctx, true); });
	pi.on("tool_call", async (event, ctx) => {
		const { role } = roleOf(ctx);
		if (!BLACKLIST[role]) return undefined;
		const synced = await syncRoleTools(ctx);
		const name = event.toolName;
		const uri = virtualPath(name, event.input);
		const reason = documentDenial(role, name, uri);
		if (reason) return { block: true, reason };
		if (BLACKLIST[role].has(name)) return { block: true, reason: `${role} cannot call ${name}.` };
		if (!synced.has(name)) {
			if (uri) return { block: true, reason: "The native kanban:// tool binding is unavailable." };
			if (isWriteTool(name)) return { block: true, reason: "The native tool lock binding is unavailable." };
		}
		return undefined;
	});
	pi.on("session_shutdown", () => {
		for (const tool of wrapped) {
			for (const undo of originals.get(tool).reverse()) undo();
			originals.delete(tool);
		}
		wrapped.clear();
		lastSelection = undefined;
		lastActive = [];
	});
}
