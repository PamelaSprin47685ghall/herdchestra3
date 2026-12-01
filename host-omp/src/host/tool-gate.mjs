// Role-based physical tool isolation + WriteLock / BashLock native wrapping.
//
// Zero AgentSession prototype monkey-patching:
//   - Uses OMP's public `pi.setActiveTools` + `pi.on("tool_call")` fail-closed
//     gate to enforce Steward / Worker / Verifier tool boundaries.
//   - Wraps built-in write tools (`edit`, `write`, `ast_edit`, `apply_patch`,
//     `manage_skill`) and shell tools (`bash`, `eval`) via OMP's public
//     `pi.registerTool` + `ctx.invokeTool` delegation inside the process-wide
//     WriteLock and BashLock queues.

import { isBashTool } from "./bash-serialization.mjs";
import { record } from "./diagnostics.mjs";
import { isWriteTool } from "./write-serialization.mjs";

const STEWARD_ALLOWED = new Set([
	"ask",
	"goal",
	"kanban_triage_apply",
	"kanban_cancel",
	"kanban_board",
	"kanban_card",
]);

const WORKER_FORBIDDEN = new Set([
	"task",
	"kanban_triage_apply",
	"kanban_cancel",
	"kanban_verdict",
]);

const VERIFIER_FORBIDDEN = new Set([
	"edit",
	"write",
	"ast_edit",
	"apply_patch",
	"manage_skill",
	"task",
	"kanban_triage_apply",
	"kanban_cancel",
	"kanban_finish",
]);

export function isToolAllowedForRole(role, toolName) {
	if (typeof toolName !== "string" || !toolName) return false;
	if (role === "steward") return STEWARD_ALLOWED.has(toolName);
	if (role === "worker") return !WORKER_FORBIDDEN.has(toolName);
	if (role === "verifier") return !VERIFIER_FORBIDDEN.has(toolName);
	return false;
}

export function filterActiveToolsForRole(role, allToolNames, requiredKanbanTools = []) {
	const available = new Set(Array.isArray(allToolNames) ? allToolNames : []);
	const out = [];
	for (const name of available) {
		if (isToolAllowedForRole(role, name)) out.push(name);
	}
	for (const name of requiredKanbanTools) {
		if (isToolAllowedForRole(role, name) && !out.includes(name)) out.push(name);
	}
	return out;
}

/**
 * Wrap built-in write and bash tools via OMP's public `pi.registerTool` +
 * `ctx.invokeTool` mechanism so every execution passes through WriteLock /
 * BashLock without touching AgentSession prototypes.
 */
export function wrapBuiltInLockTools(pi, { writeQueue, bashQueue, wrappedSet }) {
	const missing = ["getAllTools", "registerTool"].filter((name) => typeof pi?.[name] !== "function");
	if (missing.length > 0) {
		record("tool-gate", new Error(`Host lacks pi.${missing.join(", pi.")}; built-in write/bash tools are NOT lock-wrapped.`), {
			phase: "wrap-locks",
			missing,
		});
		return [];
	}
	const wrappedNames = [];
	const allTools = pi.getAllTools();
	if (!Array.isArray(allTools)) return wrappedNames;

	for (const info of allTools) {
		const name = info?.name;
		if (typeof name !== "string" || wrappedSet.has(name)) continue;
		const wrapWrite = isWriteTool(name);
		const wrapBash = isBashTool(name);
		if (!wrapWrite && !wrapBash) continue;

		wrappedSet.add(name);
		wrappedNames.push(name);

		pi.registerTool({
			name,
			label: info.label ?? name,
			...(info.loadMode ? { loadMode: info.loadMode } : {}),
			description: info.description ?? "",
			parameters: info.parameters ?? { type: "object" },
			...(Array.isArray(info.promptGuidelines) ? { promptGuidelines: info.promptGuidelines } : {}),
			execute(_toolCallId, params, signal, onUpdate, ctx) {
				if (typeof ctx?.invokeTool !== "function") {
					throw new Error(`Host does not expose ctx.invokeTool for wrapped built-in "${name}".`);
				}
				if (wrapWrite) {
					return writeQueue.serializeWrite(
						name,
						params,
						ctx.cwd,
						() => ctx.invokeTool(params, { signal, onUpdate }),
						signal,
					);
				}
				return bashQueue.serializeBash(
					name,
					params,
					(boundedSignal) => ctx.invokeTool(params, { signal: boundedSignal, onUpdate }),
					signal,
				);
			},
		});
	}
	return wrappedNames;
}

export function installToolGate({ pi, roleOf, writeQueue, bashQueue, toolSets }) {
	const wrappedSet = new Set();

	async function syncRoleTools(ctx) {
		const { role } = roleOf(ctx);
		if (role === "worker" || role === "verifier") {
			try {
				wrapBuiltInLockTools(pi, { writeQueue, bashQueue, wrappedSet });
			} catch (error) {
				record("tool-gate", error, { phase: "wrap-locks", role });
			}
		}
		if (typeof pi?.setActiveTools === "function") {
			try {
				const all = typeof pi.getAllTools === "function"
					? pi.getAllTools().map((t) => t?.name).filter(Boolean)
					: typeof pi.getActiveTools === "function"
						? pi.getActiveTools()
						: [];
				const required =
					role === "steward"
						? toolSets.steward
						: role === "worker"
							? toolSets.worker
							: toolSets.verifier;
				const nextActive = filterActiveToolsForRole(role, all, required);
				await pi.setActiveTools(nextActive);
			} catch (error) {
				record("tool-gate", error, { phase: "set-active-tools", role });
			}
		}
	}

	pi.on("session_start", (_event, ctx) => syncRoleTools(ctx));

	pi.on("tool_call", (event, ctx) => {
		const { role } = roleOf(ctx);
		const toolName = event?.toolName;
		if (!isToolAllowedForRole(role, toolName)) {
			const reason =
				role === "steward"
					? `Steward cannot call "${toolName}". Delegate work via kanban_triage_apply.`
					: role === "verifier"
						? `Verifier is read-only (+ serialized bash) and cannot call "${toolName}".`
						: `Worker cannot call "${toolName}". Use kanban_propose for side discoveries or kanban_finish to conclude.`;
			return { block: true, reason };
		}
		return undefined;
	});

	return { syncRoleTools };
}
