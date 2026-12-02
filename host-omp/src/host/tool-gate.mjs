// Keep OMP's native tool objects and presenters; change only dispatch and role metadata.
import { sep } from "node:path";
import { record } from "./diagnostics.mjs";
import { documentDenial, documentDescription, documentError, hasKanbanTarget, isKanbanPath, kanbanTargets, pathTargets, unwrapPath } from "../domain/tool-document-policy.mjs";
import { invokeKanbanFile } from "./kanban-protocol.mjs";
import { computeToolSelection, isToolBlacklisted, roleHasBlacklist, ROLE_BLACKLIST, selectionDrifted } from "../domain/tool-gate-policy.mjs";
import { isWriteTool, normalizeTargetPath } from "./write-serialization.mjs";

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

async function departWithGoal({ engine, storage }, identity, op, invoke, signal) {
	const { cardId, epoch, onTerminal } = identity;
	const deliverable = await storage.readDeliverable(cardId, "devops");
	if (op === "complete" && !deliverable.text?.trim()) {
		return documentError(`Write a non-empty kanban://${cardId}/devops/SKILL.md first.`, "INVALID_REPORT");
	}
	signal?.throwIfAborted();
	const out = await invoke();
	if (!out?.isError) {
		const expected = op === "complete" ? "complete" : op === "pause" ? "paused" : "dropped";
		if (out?.details?.goal?.status !== expected) return documentError("Native goal did not reach the requested state.", "INVALID_OUTCOME");
		const result = engine.station.reconcileDevOpsGoal(cardId, epoch, op, deliverable);
		if (!result.ok) return documentError(result.message, result.code);
		onTerminal?.("goal");
	}
	return out;
}

export function installToolGate({ pi, roleOf, writeQueue, protocolFor, onAgent, onStageContract, guardStage = () => true, loadOmp = () => import("@oh-my-pi/pi-coding-agent") }) {
	const originals = new WeakMap();
	const wrapped = new Set();
	const editModes = new WeakMap();
	let runtime;
	let nativeInspector;
	let lastSelection;
	let lastActive = [];
	let diagnosed = false;

	function wrap(live, ctx, session, role) {
		const name = live.name;
		const devopsGoal = role === "devops" && name === "goal";
		const description = devopsGoal ? "DevOps departure: write devops/SKILL.md before complete; pause yields the card, and drop blocks it." : documentDescription(role, name);
		if (!description && !isWriteTool(name) && !(role === "qa" && name === "goal")) return false;
		if (originals.has(live)) return false;
		// The OMP registry object is an ExtensionToolWrapper. Put protocol and
		// locks underneath its approvals, event hooks, and preflight/postflight.
		const target = session?.extensionRunner && live.runner === session.extensionRunner ? live.tool : live;
		const execute = target.execute;
		const editMode = () => target.mode === "replace" && target.customFormat ? "magic" : target.mode;
		if (typeof execute !== "function") return false;
		const restore = [];
		try {
			replace(target, "execute", { writable: true, value: function (id, params, signal, onUpdate, toolCtx) {
				if (!guardStage(ctx)) return documentError("This Kanban stage is no longer active.");
				const identity = roleOf(ctx);
				const mode = name === "edit" ? editMode() : undefined;
				const reason = documentDenial(identity, name, params, mode);
				if (reason || isToolBlacklisted(role, name)) return documentError(reason ?? `${role} cannot call ${name}.`);
				const invoke = (translated) => guardStage(ctx) && roleOf(ctx).epoch === identity.epoch
					? execute.call(this, id, translated, signal, onUpdate, toolCtx)
					: documentError("This Kanban stage is no longer active.");
				const lock = (translated, run) => writeQueue.serializeWrite(name, translated, ctx.cwd, run, signal);
				if (devopsGoal && ["complete", "pause", "drop"].includes(params?.op)) {
					return lock(params, () => departWithGoal(protocolFor(ctx), identity, params.op, () => invoke(params), signal));
				}
				const virtual = hasKanbanTarget(name, params, mode);
				const route = () => virtual
					? invokeKanbanFile(protocolFor(ctx), identity, name, params, invoke, lock, mode)
					: lock(params, () => invoke(params));
				if (name === "edit" && mode && mode !== "magic") return inspectEdit(ctx, identity, params, mode, route);
				if (name === "write" || name === "edit") {
					const denied = physicalPathDenial(ctx, identity, pathTargets(name, params, mode));
					return denied ?? route();
				}
				if (virtual) return route();
				return isWriteTool(name) ? lock(params, () => invoke(params)) : invoke(params);
			} }, restore);
			if (description) {
				const nativeDescription = Object.getOwnPropertyDescriptor(live, "description")?.get;
				const originalDescription = nativeDescription ? undefined : live.description;
				replace(live, "description", { get() {
					return `${description}\n\n${nativeDescription?.call(this) ?? originalDescription ?? ""}`;
				} }, restore);
			}
		} catch (error) {
			for (const undo of restore.reverse()) undo();
			throw error;
		}
		if (name === "edit" && ctx && typeof ctx === "object") editModes.set(ctx.sessionManager ?? ctx, editMode);
		originals.set(live, restore);
		wrapped.add(live);
		return true;
	}

	function physicalPathDenial(ctx, { role }, paths) {
		if (role !== "devops" || !paths.some((path) => !isKanbanPath(path))) return;
		const root = normalizeTargetPath(".kanban", ctx.cwd);
		if (!root) return documentError("The local Kanban directory could not be resolved.");
		for (const path of paths) {
			if (isKanbanPath(path)) continue;
			const target = normalizeTargetPath(path, ctx.cwd);
			if (!target || target.startsWith("url:")) return documentError("The local write path could not be verified.");
			if (target === root || target.startsWith(root + sep)) return documentError("Use authorized kanban:// paths for Kanban documents.");
		}
	}

	async function inspectEdit(ctx, identity, params, mode, run) {
		let inspection;
		try {
			nativeInspector ??= import("@oh-my-pi/pi-natives").then(({ editInspect }) => editInspect);
			inspection = (await nativeInspector)(mode, JSON.stringify(params));
		} catch (error) {
			record("tool-gate", error, { role: identity.role, mode });
			return documentError("Native edit paths could not be verified.");
		}
		const paths = [...inspection.paths, ...inspection.fileOps.flatMap(({ path, to }) => to ? [path, to] : [path])].map(unwrapPath);
		const reason = documentDenial(identity, "edit", params, mode, paths);
		if (reason) return documentError(reason);
		const operands = new Set(kanbanTargets("edit", params, mode));
		if ((identity.role !== "devops" && !paths.length) || paths.some((path) => isKanbanPath(path) && !operands.has(path))) {
			return documentError("Native edit paths could not be translated; use explicit kanban:// paths.");
		}
		return physicalPathDenial(ctx, identity, paths) ?? run();
	}

	async function syncRoleTools(ctx, checkContract = false) {
		const { role, preserveTools } = roleOf(ctx);
		const instrumented = new Set();
		if (!roleHasBlacklist(role)) return instrumented;
		try {
			if (typeof pi.getAllTools !== "function" || typeof pi.setActiveTools !== "function") throw new Error("Host lacks pi.getAllTools or pi.setActiveTools.");
			if (!runtime && !ctx?.session?.getToolByName && !Array.isArray(ctx?.agent?.state?.tools)) runtime = pi.pi ? Promise.resolve(pi.pi) : loadOmp().catch(() => ({}));
			if (!guardStage(ctx)) return instrumented;
			const { infos, session } = captureInventory(pi, ctx, runtime && (await runtime).AgentSession);
			const agent = session?.agent ?? ctx?.agent;
			onAgent?.(ctx, agent, session);
			const preserved = preserveTools ? new Set(session?.getEnabledToolNames?.() ?? pi.getActiveTools()) : null;
			const next = computeToolSelection(infos, role, preserved);
			let changed = false;
			for (const { name, sourceInfo } of infos) {
				if (sourceInfo && sourceInfo.source !== "builtin") continue;
				const tool = session?.getToolByName?.(name) ?? agent?.state?.tools?.find((entry) => entry.name === name);
				if (tool) {
					changed = wrap(tool, ctx, session, role) || changed;
					if (originals.has(tool)) instrumented.add(name);
				}
			}
			const active = pi.getActiveTools?.();
			const selectionDriftedNow = selectionDrifted(active, ROLE_BLACKLIST[role], lastActive);
			const selection = next.join("\0");
			if (changed || selection !== lastSelection || selectionDriftedNow) {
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
			if (checkContract && role !== "steward" && guardStage(ctx)) {
				const activeTools = new Set(session?.getEnabledToolNames?.() ?? pi.getActiveTools?.());
				const tools = pi.getAllTools().filter(({ name }) => activeTools.has(name));
				await onStageContract?.(ctx, tools, session);
			}
			return instrumented;
		} catch (error) {
			if (!diagnosed) record("tool-gate", error, { role });
			diagnosed = true;
			return instrumented;
		}
	}

	pi.on("session_start", async (_event, ctx) => { await syncRoleTools(ctx, true); });
	pi.on("before_agent_start", async (_event, ctx) => { await syncRoleTools(ctx, true); });
	pi.on("tool_call", async (event, ctx) => {
		const blocked = { block: true, reason: "This Kanban stage is no longer active." };
		if (!guardStage(ctx)) return blocked;
		const identity = roleOf(ctx);
		const { role } = identity;
		if (!roleHasBlacklist(role)) return undefined;
		const synced = await syncRoleTools(ctx);
		if (!guardStage(ctx) || roleOf(ctx).epoch !== identity.epoch) return blocked;
		const name = event.toolName;
		const mode = editModes.get(ctx.sessionManager ?? ctx)?.();
		const reason = documentDenial(identity, name, event.input, mode);
		if (reason) return { block: true, reason };
		if (isToolBlacklisted(role, name)) return { block: true, reason: `${role} cannot call ${name}.` };
		if (!synced.has(name)) {
			if (role === "devops" && name === "goal") return { block: true, reason: "The native goal departure binding is unavailable." };
			if (hasKanbanTarget(name, event.input)) return { block: true, reason: "The native kanban:// tool binding is unavailable." };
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
