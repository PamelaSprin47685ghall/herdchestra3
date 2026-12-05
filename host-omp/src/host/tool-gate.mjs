// Role tool gate, `todo://` virtual path interception,
// and per-path repository write serialization.

import {
	documentDenial,
	documentDescription,
	documentError,
	hasTodoTarget,
	isTodoPath,
	todoTargets,
	unwrapPath,
} from "../domain/tool-document-policy.mjs";
import {
	computeToolSelection,
	goalCompletionDenial,
	isManagedToolRole,
	isToolDenied,
	selectionDrifted,
	stewardSelfDispatchDenial,
} from "../domain/tool-gate-policy.mjs";
import { record } from "./diagnostics.mjs";
import { invokeTodoFile } from "./todo-protocol.mjs";
import { isWriteTool } from "./write-serialization.mjs";

function captureInventory(pi, ctx, AgentSession) {
	let session = ctx?.session;
	const proto = AgentSession?.prototype;
	const original = proto?.getAllToolInfos;
	if (
		session?.getToolByName ||
		Array.isArray(ctx?.agent?.state?.tools) ||
		!ctx?.sessionManager ||
		typeof original !== "function"
	) {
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

export function installToolGate({
	pi,
	roleOf,
	writeQueue,
	protocolFor,
	onAgent,
	onStageContract,
	guardStage = () => true,
	loadOmp = () => import("@oh-my-pi/pi-coding-agent"),
}) {
	const originals = new WeakMap();
	const wrapped = new Set();
	const editModes = new WeakMap();
	let runtime;
	let nativeInspector;
	let lastSelection;
	let lastActive = [];
	let stewardActiveSnapshot = null;
	let workerMutatedExtensionActive = false;
	let diagnosed = false;

	function wrap(live, ctx, session, role) {
		const name = live.name;
		const description = documentDescription(role, name);
		if (originals.has(live)) return false;

		const target = session?.extensionRunner && live.runner === session.extensionRunner ? live.tool : live;
		const execute = target.execute;
		const editMode = () => (target.mode === "replace" && target.customFormat ? "magic" : target.mode);
		if (typeof execute !== "function") return false;

		const restore = [];
		try {
			replace(
				target,
				"execute",
				{
					writable: true,
					value: function (id, params, signal, onUpdate, toolCtx) {
						if (!guardStage(ctx)) return documentError("This Worker stage is no longer active.");
						const identity = roleOf(ctx);
						const activeRole = identity.role;
						const mode = name === "edit" ? editMode() : undefined;
						if (isToolDenied(activeRole, name)) {
							return documentError(`${activeRole} cannot call ${name}.`);
						}
						const snapshot = protocolFor(ctx)?.engine?.station?.snapshot?.();
						const goalReason = goalCompletionDenial(name, params, snapshot);
						if (goalReason) return documentError(goalReason, "GOAL_INCOMPLETE");
						const selfDispatchReason = stewardSelfDispatchDenial(
							activeRole,
							name,
							params,
							mode,
							snapshot,
							[],
							{ deferNativeEditInspection: true },
						);
						if (selfDispatchReason) return documentError(selfDispatchReason, "DISPATCH_REQUIRED");
						const reason = documentDenial(identity, name, params, mode);
						if (reason) return documentError(reason);

						const invoke = (translated) =>
							guardStage(ctx) && roleOf(ctx).epoch === identity.epoch
								? execute.call(this, id, translated, signal, onUpdate, toolCtx)
								: documentError("This Worker stage is no longer active.");
						const lock = (translated, run) =>
							writeQueue.serializeWrite(name, translated, ctx.cwd, run, signal);

						const virtual = hasTodoTarget(name, params, mode);
						const route = () =>
							virtual
								? invokeTodoFile(protocolFor(ctx), identity, name, params, invoke, mode, {
										toolCallId: id,
										ctx: toolCtx ?? ctx,
										session,
									})
								: isWriteTool(name)
									? lock(params, () => invoke(params))
									: invoke(params);

						if (name === "edit" && mode && mode !== "magic" && typeof params?.old_string !== "string") {
							return inspectEdit(ctx, identity, params, mode, route);
						}
						return route();
					},
				},
				restore,
			);
			if (description) {
				const nativeDescription = Object.getOwnPropertyDescriptor(live, "description")?.get;
				const originalDescription = nativeDescription ? undefined : live.description;
				replace(
					live,
					"description",
					{
						get() {
							return `${description}\n\n${nativeDescription?.call(this) ?? originalDescription ?? ""}`;
						},
					},
					restore,
				);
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

	async function inspectEdit(ctx, identity, params, mode, run) {
		let inspection;
		try {
			nativeInspector ??= import("@oh-my-pi/pi-natives").then(({ editInspect }) => editInspect);
			inspection = (await nativeInspector)(mode, JSON.stringify(params));
		} catch (error) {
			record("tool-gate", error, { role: identity.role, mode });
			return documentError("Native edit paths could not be verified.");
		}
		const paths = [
			...inspection.paths,
			...inspection.fileOps.flatMap(({ path: p, to }) => (to ? [p, to] : [p])),
		].map(unwrapPath);
		const selfDispatchReason = stewardSelfDispatchDenial(
			identity.role,
			"edit",
			params,
			mode,
			protocolFor(ctx)?.engine?.station?.snapshot?.(),
			paths,
		);
		if (selfDispatchReason) return documentError(selfDispatchReason, "DISPATCH_REQUIRED");
		const reason = documentDenial(identity, "edit", params, mode, paths);
		if (reason) return documentError(reason);
		const operands = new Set(todoTargets("edit", params, mode));
		if (paths.some((p) => isTodoPath(p) && !operands.has(p))) {
			return documentError("Native edit paths could not be translated; use explicit todo:// paths.");
		}
		return run();
	}

	async function syncRoleTools(ctx, checkContract = false) {
		const { role, preserveTools } = roleOf(ctx);
		const instrumented = new Set();
		if (!isManagedToolRole(role)) return instrumented;
		try {
			if (typeof pi.getAllTools !== "function" || typeof pi.setActiveTools !== "function") {
				throw new Error("Host lacks pi.getAllTools or pi.setActiveTools.");
			}
			if (!runtime && !ctx?.session?.getToolByName && !Array.isArray(ctx?.agent?.state?.tools)) {
				runtime = pi.pi ? Promise.resolve(pi.pi) : loadOmp().catch(() => ({}));
			}
			if (!guardStage(ctx)) return instrumented;
			const { infos, session } = captureInventory(pi, ctx, runtime && (await runtime).AgentSession);
			const agent = session?.agent ?? ctx?.agent;
			onAgent?.(ctx, agent, session);
			const sessionActive = session?.getEnabledToolNames?.();
			const hostActive = sessionActive ?? pi.getActiveTools?.();
			if (role === "steward" && (sessionActive || !workerMutatedExtensionActive)) {
				stewardActiveSnapshot = hostActive ? [...hostActive] : null;
			}
			const preserved = preserveTools ? new Set(hostActive) : null;
			const selectionBasis = role === "steward" ? (sessionActive ?? stewardActiveSnapshot) : hostActive;
			const next = computeToolSelection(infos, role, preserved, selectionBasis);
			let changed = false;
			for (const info of infos) {
				const { name, sourceInfo } = info;
				if (sourceInfo && sourceInfo.source !== "builtin") continue;
				const tool =
					session?.getToolByName?.(name) ??
					agent?.state?.tools?.find((entry) => entry.name === name) ??
					(typeof info?.execute === "function" ? info : null);
				if (tool) {
					changed = wrap(tool, ctx, session, role) || changed;
					if (originals.has(tool)) instrumented.add(name);
				}
			}
			const active = sessionActive ?? pi.getActiveTools?.();
			const selectionDriftedNow = selectionDrifted(active, role, lastActive);
			const selection = next.join("\0");
			if (changed || selection !== lastSelection || selectionDriftedNow) {
				if (role !== "steward" && typeof session?.setActiveToolsByName === "function") {
					await session.setActiveToolsByName(next);
				} else {
					await pi.setActiveTools(next);
					if (role === "worker") workerMutatedExtensionActive = true;
					else workerMutatedExtensionActive = false;
				}
				lastSelection = selection;
				lastActive = [...(session?.getEnabledToolNames?.() ?? pi.getActiveTools?.() ?? [])];
				if (role === "steward") stewardActiveSnapshot = [...lastActive];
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

	pi.on("session_start", async (_event, ctx) => {
		await syncRoleTools(ctx, true);
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		await syncRoleTools(ctx, true);
	});
	pi.on("tool_call", async (event, ctx) => {
		const blocked = { block: true, reason: "This Worker stage is no longer active." };
		if (!guardStage(ctx)) return blocked;
		const identity = roleOf(ctx);
		const { role } = identity;
		if (!isManagedToolRole(role)) return undefined;
		const synced = await syncRoleTools(ctx);
		if (!guardStage(ctx) || roleOf(ctx).epoch !== identity.epoch) return blocked;
		const name = event.toolName;
		const mode = editModes.get(ctx.sessionManager ?? ctx)?.();
		if (isToolDenied(role, name)) return { block: true, reason: `${role} cannot call ${name}.` };
		const snapshot = protocolFor(ctx)?.engine?.station?.snapshot?.();
		const goalReason = goalCompletionDenial(name, event.input, snapshot);
		if (goalReason) return { block: true, reason: goalReason };
		const selfDispatchReason = stewardSelfDispatchDenial(
			role,
			name,
			event.input,
			mode,
			snapshot,
			[],
			{ deferNativeEditInspection: true },
		);
		if (selfDispatchReason) return { block: true, reason: selfDispatchReason };
		const reason = documentDenial(identity, name, event.input, mode);
		if (reason) return { block: true, reason };
		if (!synced.has(name)) {
			if (hasTodoTarget(name, event.input)) {
				return { block: true, reason: "The native todo:// tool binding is unavailable." };
			}
			if (isWriteTool(name)) {
				return { block: true, reason: "The native tool lock binding is unavailable." };
			}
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
		stewardActiveSnapshot = null;
		workerMutatedExtensionActive = false;
	});
}
