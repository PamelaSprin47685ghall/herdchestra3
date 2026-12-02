// Native OMP task runner adapter (zero AgentSession prototype patching).
//
// Executes each Kanban DevOps or QA stage through OMP's native
// `runSubprocess` primitive, binding `agentId -> { role, cardId, epoch, onTerminal }`
// in ProcessRegistry so the child's loaded extension shares the live BoardStation
// and WriteLock. Calling `kanban_finish` or `kanban_verdict` triggers
// `onTerminal()`, aborting the child's per-run AbortController cleanly to free
// concurrency slots immediately (CSP D2).

import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { record } from "./diagnostics.mjs";
import { clearSessionQueues } from "./queue-clear.mjs";

const MAIN_EXTENSION_PATH = fileURLToPath(new URL("../main.mjs", import.meta.url));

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
	const isQa = spec.role === "qa";
	return {
		name: isQa ? "kanban-qa" : "kanban-devops",
		description: spec.label,
		systemPrompt: isQa
			? "You own independent, adversarial quality assurance. Inspect actual behavior, exercise every AI Manual Check with clean eyes, and report a verdict with evidence via kanban_verdict."
			: "You own end-to-end DevOps delivery for your assigned card, including implementation and build/runtime reliability. Exercise the checks, send side discoveries via kanban_propose, and conclude via kanban_finish.",
		source: "project",
	};
}

async function fileExists(file) {
	try { return (await stat(file)).isFile(); }
	catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function fingerprint(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function toolFingerprint(tools) {
	return fingerprint(tools.map(({ name, description, parameters }) => [name, description, parameters]).sort(([a], [b]) => a.localeCompare(b)));
}

async function archiveSession(file) {
	const archived = `${file}.${randomUUID()}.previous`;
	for (const suffix of ["", ".tombstone"]) {
		try { await rename(file + suffix, archived + suffix); }
		catch (error) { if (error.code !== "ENOENT") throw error; }
	}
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
	runtime = pi?.pi,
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
		const devops = spec.role === "devops";
		const agentId = devops ? `${spec.cardId}-devops` : spec.id;
		const artifactsDir = devops ? join(cwd, ".kanban", "agent-sessions") : undefined;
		const sessionFile = artifactsDir ? join(artifactsDir, `${agentId}.jsonl`) : undefined;
		const parent = rootCtx?.sessionManager;
		const parentAgentId = rootCtx?.agent?.id ?? runtime?.MAIN_AGENT_ID;
		const rootSessionId = parent?.getSessionId?.();
		let sessionResumed = false;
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

		let resuming = false;
		let observedContract;
		let lastUsage;
		let checkpointRef;
		let contractVerified = false;
		let key;
		let resumeController;
		const ref = spec.sessionRef;
		registry.bindAgent(agentId, {
			role: spec.role,
			cardId: spec.cardId,
			epoch: spec.epoch,
			subscriberId: spec.id,
			onTerminal,
			get preserveTools() { return spec.role === "devops" && Boolean(runtime?.AgentRegistry); },
			get resuming() { return resuming; },
			onContract(tools, session) {
				observedContract = toolFingerprint(tools);
				// OMP 19.4.1 reports unset effort on spawn and restores it as "off".
				const effort = session?.configuredThinkingLevel?.() ?? "off";
				const liveModel = session?.model;
				const identity = liveModel && `${liveModel.provider}/${liveModel.id}`;
				if (resuming) {
					contractVerified = ref.toolFingerprint === observedContract && (ref.effort ?? "off") === effort && ref.modelIdentity === identity;
					if (!contractVerified) resumeController.abort("KANBAN_INCOMPATIBLE_CONTRACT");
				} else if (key && identity && !checkpointRef) {
					checkpointRef = { agentId, sessionFile, compatibilityKey: key, model: identity, modelIdentity: identity, effort, toolFingerprint: observedContract };
					spec.onSessionRef?.(checkpointRef);
				}
			},
			onUsage(usage) { lastUsage = usage; },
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
			const agent = buildAgentDefinition(spec);
			const selector = spec.model ?? parentModel;
			const inventory = devops && pi?.getAllTools?.();
			const extensions = extensionPath ? [extensionPath] : undefined;
			key = devops && runtime?.VERSION && inventory
				? fingerprint([runtime.VERSION, agent.systemPrompt, toolFingerprint(inventory), extensions, selector, spec.effort])
				: null;
			const ompRegistry = runtime?.AgentRegistry?.global();
			const nativeRegistry = devops ? ompRegistry : null;
			const rootSession = parentAgentId ? ompRegistry?.get(parentAgentId)?.session : null;
			const shared = {
				id: agentId,
				index,
				description: spec.label,
				agent,
				eventBus: pi?.events,
				artifactsDir,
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
			};
			const canResume = devops && spec.allowResume && spec.resumePrompt && ref?.agentId === agentId && ref.sessionFile === sessionFile &&
				key && ref.compatibilityKey === key && (!nativeRegistry || ref.toolFingerprint) && typeof runtime?.runSubagentFollowUpTurn === "function";
			let singleResult;
			if (canResume && await fileExists(sessionFile) && !runController.signal.aborted) {
				resuming = true;
				resumeController = new AbortController();
				let registered;
				try {
					registered = nativeRegistry?.get(agentId);
					// One-shot OMP runs normally unregister; an aborted run leaves a tombstone.
					// Either parked registration or native tombstone reopening uses the cold reviver.
					if (!registered && nativeRegistry) {
						registered = nativeRegistry.register({ id: agentId, displayName: agent.name, kind: "sub", parentId: parentAgentId, sessionFile, session: null, status: "parked", history: { rootSessionId } });
					}
					if (registered && registered.sessionFile !== sessionFile) throw new Error("DevOps agent ID is owned by a different session.");
					singleResult = await runtime.runSubagentFollowUpTurn({ ...shared, signal: AbortSignal.any([runController.signal, resumeController.signal]), get message() {
						// OMP reads the message after reviving the session and replaying its start hooks.
						runController.signal.throwIfAborted();
						if (nativeRegistry && !contractVerified) throw new Error("DevOps revival did not validate the saved contract.");
						resumeController.signal.throwIfAborted();
						return spec.resumePrompt;
					} });
					sessionResumed = !resumeController.signal.aborted && (terminalCommitted || (singleResult?.exitCode === 0 && !singleResult?.error && !singleResult?.aborted));
				} catch (error) {
					record("task-runner", error, { cardId: spec.cardId, phase: "revive" });
				} finally {
					// Follow-up adopts the cold session; Kanban stages are one-shot.
					const live = nativeRegistry?.get(agentId);
					if (live?.sessionFile === sessionFile && live.session) {
						await runtime.finalizeSubagentLifecycle({ id: agentId, session: live.session, aborted: false, keepAlive: false, isolated: false, agentIdleTtlMs: 0, reviveSession: null });
					} else if (registered?.status === "parked") nativeRegistry.unregister(agentId, registered);
				}
				resuming = false;
			}
			if (!sessionResumed && !terminalCommitted && !runController.signal.aborted) {
				observedContract = undefined;
				lastUsage = undefined;
				if (artifactsDir) {
					spec.onSessionRef?.(null);
					await mkdir(artifactsDir, { recursive: true });
					const old = nativeRegistry?.get(agentId);
					if (old?.sessionFile === sessionFile && !old.session) nativeRegistry.unregister(agentId, old);
					// runSubprocess opens an existing file in place, which isn't a fresh session.
					await archiveSession(sessionFile);
				}
				singleResult = await runner({
					...shared,
					cwd,
					task: spec.prompt,
					modelOverride: spec.model ?? undefined,
					effort: spec.effort,
					parentActiveModelPattern: parentModel,
					parentActiveProvider: rootCtx?.model?.provider,
					modelRegistry: rootCtx?.modelRegistry,
					settings: rootSession?.settings,
					preloadedExtensionPaths: extensions,
					preloadedPreparedExtensions: rootSession?.preparedExtensions,
					sessionFile: parent?.getSessionFile?.(),
					parentAgentId,
					rootSessionId,
					parentSessionKey: rootSessionId,
					enableIrc: false,
					// OMP's cold reviver doesn't expose MCP management in bash. Match it on spawn.
					...(devops && rootSession ? { enableMCP: false, enableLsp: Boolean(rootSession.getToolByName?.("lsp")) } : {}),
					keepAlive: false,
					taskDepth: 0,
				});
			}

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
			const sessionRef = sessionResumed ? ref : key && (terminalCommitted || (singleResult?.exitCode === 0 && !rawError && !singleResult?.aborted)) && await fileExists(sessionFile)
				? { ...checkpointRef, agentId, sessionFile, compatibilityKey: key, model: model ?? checkpointRef?.model ?? selector ?? null, effort: checkpointRef?.effort ?? singleResult?.resolvedThinkingLevel ?? spec.effort ?? null, toolFingerprint: observedContract }
				: null;

			return {
				ok: terminalCommitted || (singleResult?.exitCode === 0 && !rawError && !singleResult?.aborted),
				aborted: !terminalCommitted && (Boolean(singleResult?.aborted) || Boolean(spec.signal?.aborted)),
				text: outputText,
				error: terminalCommitted ? null : rawError,
				sessionError: rawError,
				terminalCommitted,
				...(devops ? { sessionResumed, sessionRef } : {}),
				...(lastUsage || usage ? { usage: lastUsage ?? usage } : {}),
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
				...(devops ? { sessionResumed } : {}),
			};
		} finally {
			registry.unbindAgent(agentId);
			if (spec.signal && typeof spec.signal.removeEventListener === "function") {
				spec.signal.removeEventListener("abort", onExternalAbort);
			}
		}
	}

	return { run };
}
