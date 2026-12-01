// Native OMP task runner adapter (zero AgentSession prototype patching).
//
// Executes each Kanban Worker or Verifier stage through OMP's native
// `runSubprocess` primitive, binding `agentId -> { role, cardId, epoch, onTerminal }`
// in ProcessRegistry so the child's loaded extension shares the live BoardStation,
// WriteLock, and BashLock. Calling `kanban_finish` or `kanban_verdict` triggers
// `onTerminal()`, aborting the child's per-run AbortController cleanly to free
// concurrency slots immediately (CSP D2).

import { fileURLToPath } from "node:url";
import { record } from "./diagnostics.mjs";
import { clearSessionQueues } from "./queue-clear.mjs";

const MAIN_EXTENSION_PATH = fileURLToPath(new URL("../main.mjs", import.meta.url));

const WORKER_TOOLS = Object.freeze([
	"read",
	"grep",
	"glob",
	"find",
	"edit",
	"write",
	"ast_edit",
	"apply_patch",
	"bash",
	"eval",
	"lsp",
]);

const VERIFIER_TOOLS = Object.freeze([
	"read",
	"grep",
	"glob",
	"find",
	"bash",
	"eval",
	"lsp",
]);

async function resolveRunSubprocess(pi) {
	if (typeof pi?.pi?.runSubprocess === "function") return pi.pi.runSubprocess;
	try {
		const mod = await import("@oh-my-pi/pi-coding-agent/task/executor");
		if (typeof mod?.runSubprocess === "function") return mod.runSubprocess;
	} catch {
		// Standalone test environment without @oh-my-pi/pi-coding-agent installed.
	}
	return null;
}

function buildAgentDefinition(spec) {
	const isVerify = spec.role === "verifier";
	return {
		name: isVerify ? "kanban-verifier" : "kanban-worker",
		description: spec.label,
		systemPrompt: isVerify
			? "You are a clean-eyes Herdchestra 3 Verifier. Inspect files and run real verification commands for every AI Manual Check, then call kanban_verdict."
			: "You are a vertical Herdchestra 3 Worker. Execute only your assigned card end-to-end, propose side discoveries via kanban_propose, and conclude via kanban_finish.",
		tools: isVerify ? [...VERIFIER_TOOLS] : [...WORKER_TOOLS],
		source: "project",
	};
}

/** Whether OMP's native `runSubprocess` can be resolved in this runtime. */
export async function hasRunSubprocess(pi, override = null) {
	return typeof (override ?? (await resolveRunSubprocess(pi))) === "function";
}

function optionalNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function createTaskRunner({
	pi,
	registry,
	getRootContext,
	runSubprocessOverride = null,
	extensionPath = MAIN_EXTENSION_PATH,
	// Optional usage sink: ({ agentId, kind: "progress"|"result", tokens?, usage? }) => void.
	onUsage = null,
}) {
	let launchSeq = 0;

	async function run(spec) {
		const runner = runSubprocessOverride ?? (await resolveRunSubprocess(pi));
		if (typeof runner !== "function") {
			return {
				ok: false,
				aborted: false,
				text: "",
				error: "OMP native runSubprocess is unavailable in this runtime.",
				sessionError: null,
			};
		}

		const rootCtx = getRootContext?.() ?? null;
		const cwd = rootCtx?.cwd ?? process.cwd();
		const runController = new AbortController();
		let terminalCommitted = false;

		const onExternalAbort = () => {
			if (!runController.signal.aborted) {
				runController.abort(spec.signal?.reason ?? "KANBAN_ABORT");
			}
		};
		if (spec.signal) {
			if (spec.signal.aborted) {
				return {
					ok: false,
					aborted: true,
					text: "",
					error: "Aborted before start.",
					sessionError: null,
				};
			}
			spec.signal.addEventListener("abort", onExternalAbort, { once: true });
		}

		const onTerminal = () => {
			terminalCommitted = true;
			// Allow the tool result to return to the agent loop, then stop cleanly.
			queueMicrotask(() => {
				if (!runController.signal.aborted) {
					runController.abort("KANBAN_TERMINAL");
				}
			});
		};

		registry.bindAgent(spec.id, {
			role: spec.role,
			cardId: spec.cardId,
			epoch: spec.epoch,
			onTerminal,
		});

		spec.onLog?.({
			type: "stage_start",
			stage: spec.stage,
			role: spec.role,
			epoch: spec.epoch,
			label: spec.label,
		});

		const index = launchSeq;
		launchSeq += 1;

		try {
			const parentModel = rootCtx?.model
				? `${rootCtx.model.provider}/${rootCtx.model.id}`
				: undefined;
			const singleResult = await runner({
				cwd,
				id: spec.id,
				index,
				description: spec.label,
				agent: buildAgentDefinition(spec),
				task: spec.prompt,
				modelOverride: spec.model ?? undefined,
				parentActiveModelPattern: parentModel,
				parentActiveProvider: rootCtx?.model?.provider,
				modelRegistry: rootCtx?.modelRegistry,
				eventBus: pi?.events,
				preloadedExtensionPaths: extensionPath ? [extensionPath] : undefined,
				enableIrc: false,
				taskDepth: 0,
				signal: runController.signal,
				onProgress(progress) {
					const tokens = progress?.tokens ?? 0;
					spec.onLog?.({
						type: "progress",
						status: progress?.status ?? "running",
						currentTool: progress?.currentTool ?? null,
						tokens,
					});
					try {
						onUsage?.({ agentId: spec.id, kind: "progress", tokens });
					} catch (error) {
						record("task-runner", error, { phase: "usage-progress" });
					}
				},
				onToolResult(toolResult) {
					spec.onLog?.({
						type: "tool",
						toolName: toolResult?.toolName ?? "unknown",
						isError: Boolean(toolResult?.isError),
						text: typeof toolResult?.text === "string" ? toolResult.text.slice(0, 1200) : "",
					});
				},
			});

			const outputText = typeof singleResult?.output === "string" ? singleResult.output : "";
			const rawError = singleResult?.error ?? (singleResult?.exitCode !== 0 ? singleResult?.stderr : null) ?? null;

			spec.onLog?.({
				type: "stage_end",
				stage: spec.stage,
				epoch: spec.epoch,
				terminalCommitted,
				exitCode: singleResult?.exitCode ?? (terminalCommitted ? 0 : 1),
				error: terminalCommitted ? null : rawError,
				text: outputText.slice(0, 2000),
			});

			if (terminalCommitted || singleResult?.aborted || spec.signal?.aborted) {
				// Real OMP SingleResult/ExtensionContext expose no `.session`/`.agent`, so this is a graceful no-op there (OMP's own abort path runs `clearQueue`).
				clearSessionQueues(singleResult?.session, singleResult?.agent ?? singleResult?.session?.agent);
			}

			const usage = singleResult?.usage && typeof singleResult.usage === "object" ? singleResult.usage : undefined;
			if (usage) {
				try {
					onUsage?.({ agentId: spec.id, kind: "result", usage });
				} catch (error) {
					record("task-runner", error, { phase: "usage-result" });
				}
			}
			const reportedModel = singleResult?.resolvedModel ?? singleResult?.model;
			const model = typeof reportedModel === "string" && reportedModel ? reportedModel : undefined;
			const contextWindow = optionalNumber(singleResult?.contextWindow);

			return {
				ok: terminalCommitted || (singleResult?.exitCode === 0 && !rawError && !singleResult?.aborted),
				aborted: !terminalCommitted && (Boolean(singleResult?.aborted) || Boolean(spec.signal?.aborted)),
				text: outputText,
				error: terminalCommitted ? null : rawError,
				sessionError: rawError,
				terminalCommitted,
				...(usage ? { usage } : {}),
				...(model ? { model } : {}),
				...(contextWindow ? { contextWindow } : {}),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!terminalCommitted) record("task-runner", error, { cardId: spec.cardId, stage: spec.stage });
			spec.onLog?.({
				type: "stage_end",
				stage: spec.stage,
				epoch: spec.epoch,
				terminalCommitted,
				error: terminalCommitted ? null : message,
			});
			return {
				ok: terminalCommitted,
				aborted: !terminalCommitted && Boolean(spec.signal?.aborted),
				text: "",
				error: terminalCommitted ? null : message,
				sessionError: terminalCommitted ? null : message,
				terminalCommitted,
			};
		} finally {
			registry.unbindAgent(spec.id);
			if (spec.signal && typeof spec.signal.removeEventListener === "function") {
				spec.signal.removeEventListener("abort", onExternalAbort);
			}
		}
	}

	return { run };
}
