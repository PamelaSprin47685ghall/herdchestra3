// Native OMP task runner adapter (zero AgentSession prototype patching).
//
// Executes each Kanban DevOps or QA stage through OMP's native
// `runSubprocess` primitive, binding `agentId -> { role, cardId, epoch, onTerminal }`
// in ProcessRegistry so the child's loaded extension shares the live BoardStation
// and WriteLock. Calling `kanban_finish` or `kanban_verdict` triggers
// `onTerminal()`, aborting the child's per-run AbortController cleanly to free
// concurrency slots immediately (CSP D2).

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkdir, rename, stat } from "node:fs/promises";
import { record } from "./diagnostics.mjs";
import { clearSessionQueues } from "./queue-clear.mjs";
import { agentDefinition, canResumeSession, compatibilityKey, hookContractMatches, liveContractMatches, modelIdentity, nativeResultDetails, optionalNumber, preferredUsage, resultSessionRef, resultUsage, runOutcome, sessionCheckpoint, sessionLayout, subprocessSpec, toolFingerprint } from "../domain/task-runner-policy.mjs";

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

async function fileExists(file) {
	try { return (await stat(file)).isFile(); }
	catch (error) { if (error.code === "ENOENT") return false; throw error; }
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

export function createTaskRunner({
	pi,
	registry,
	getRootContext,
	getMaxGoalNudges = () => 2,
	runSubprocessOverride = null,
	runtime = pi?.pi,
	extensionPath = MAIN_EXTENSION_PATH,
	// Optional usage sink: ({ agentId, kind: "progress"|"result", tokens?, usage? }) => void.
	onUsage = null,
}) {
	let launchSeq = 0;

	async function enableGoalTool(session) {
		if (typeof session.getEnabledToolNames !== "function" || typeof session.setActiveToolsByName !== "function") return;
		const names = session.getEnabledToolNames();
		if (!names.includes("goal")) await session.setActiveToolsByName([...names, "goal"]);
		if (!session.getEnabledToolNames().includes("goal")) throw new Error("OMP goal tool unavailable for DevOps session");
	}

	async function armGoal(session, objective) {
		const goal = session?.goalRuntime;
		if (!goal?.createGoal || !goal?.dropGoal || !goal?.buildContinuationPrompt) throw new Error("OMP task goal runtime unavailable");
		await goal.dropGoal();
		await goal.createGoal({ objective });
		try { await enableGoalTool(session); }
		catch (error) { await goal.dropGoal(); throw error; }
		return goal;
	}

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
		const parentSessionFile = rootCtx?.sessionManager?.getSessionFile?.();
		const { devops, agentId, artifactsDir, sessionFile } = sessionLayout({ spec, cwd, parentSessionFile });
		const parentAgentId = rootCtx?.agent?.id ?? runtime?.MAIN_AGENT_ID;
		const rootSessionId = rootCtx?.sessionManager?.getSessionId?.();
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
		let goal;
		let goalSession;
		let goalError;
		let key;
		let resumeController;
		const ref = spec.sessionRef;
		registry.bindAgent(agentId, {
			role: spec.role,
			cardId: spec.cardId,
			epoch: spec.epoch,
			subscriberId: spec.id,
			onTerminal,
			async beforeFinish() {
				if (!goalSession || typeof goalSession.getGoalModeState !== "function") return "The DevOps goal is not available yet; continue working and retry when goal mode is ready.";
				const state = goalSession.getGoalModeState();
				const status = state?.goal?.status;
				if (!status || status === "complete" || status === "dropped") return undefined;
				if (status === "paused") { await goal.resumeGoal(); await enableGoalTool(goalSession); }
				return "The DevOps goal has not ended. Finish and verify the work, then call goal({ op: \"complete\" }) before kanban_finish. If genuinely blocked, call goal({ op: \"drop\" }) before kanban_finish({ status: \"yield\", report }). A paused goal is resumed so its goal tool remains available.";
			},
			get preserveTools() { return spec.role === "devops" && Boolean(runtime?.AgentRegistry); },
			get resuming() { return resuming; },
			async onContract(tools, session) {
				if (devops && !goal && !goalError) {
					try {
						goal = await armGoal(session, resuming ? `${spec.prompt}\n\n${spec.resumePrompt}` : spec.prompt);
						goalSession = session;
					}
					catch (error) { goalError = error; runController.abort("KANBAN_GOAL_UNAVAILABLE"); }
				}
				const enabled = session?.getEnabledToolNames?.();
				const inventory = enabled && session?.getAllToolInfos?.();
				observedContract = toolFingerprint(inventory ? inventory.filter(({ name }) => enabled.includes(name)) : tools);
				// OMP 19.4.1 reports unset effort on spawn and restores it as "off".
				const effort = session?.configuredThinkingLevel?.() ?? "off";
				const liveModel = session?.model;
				const identity = modelIdentity(liveModel);
				if (resuming) {
					contractVerified = hookContractMatches(ref, observedContract, session);
					if (!contractVerified) resumeController.abort("KANBAN_INCOMPATIBLE_CONTRACT");
				} else if (key && identity && !checkpointRef) {
					checkpointRef = sessionCheckpoint({ agentId, sessionFile, compatibilityKey: key, model: identity, effort, toolFingerprint: observedContract });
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
			const parentModel = rootCtx?.model ? modelIdentity(rootCtx.model) : undefined;
			const agent = agentDefinition(spec);
			const selector = spec.model ?? parentModel;
			const inventory = devops && pi?.getAllTools?.();
			const extensions = extensionPath ? [extensionPath] : undefined;
			key = compatibilityKey({ runtime, agent, inventory, extensions, selector, effort: spec.effort });
			const ompRegistry = runtime?.AgentRegistry?.global();
			const nativeRegistry = devops ? ompRegistry : null;
			const rootSession = parentAgentId ? ompRegistry?.get(parentAgentId)?.session : null;
			const subagentEventBus = rootSession?.subagentEventBus ?? pi?.events;
			const shared = {
				id: agentId,
				index,
				description: spec.label,
				agent,
				detached: true,
				eventBus: pi?.events,
				subagentEventBus,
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
			const releasePriorAgent = async (prior) => {
				if (!prior || !ompRegistry) return;
				if (prior.session) {
					if (typeof runtime?.AgentLifecycleManager?.global === "function") {
						await runtime.AgentLifecycleManager.global().release(agentId, prior);
					} else if (typeof runtime?.finalizeSubagentLifecycle === "function") {
						await runtime.finalizeSubagentLifecycle({ id: agentId, session: prior.session, aborted: false, keepAlive: false, isolated: false, agentIdleTtlMs: 0, reviveSession: null });
					}
				}
				const current = ompRegistry.get(agentId);
				if (current === prior && !current.session) ompRegistry.unregister(agentId, current);
			};
			const resumeCandidate = canResumeSession({
				devops,
				allowResume: spec.allowResume,
				resumePrompt: spec.resumePrompt,
				sessionRef: ref,
				agentId,
				sessionFile,
				compatibilityKey: key,
				hasSessionFile: true,
				nativeRegistry,
				runFollowUp: runtime?.runSubagentFollowUpTurn,
			});
			const canResume = resumeCandidate && await fileExists(sessionFile);
			let singleResult;
			if (canResume && !runController.signal.aborted) {
				resuming = true;
				resumeController = new AbortController();
				let registered;
				try {
					registered = nativeRegistry?.get(agentId);
					// A kept-alive DevOps worker stays `idle` or `parked` in AgentRegistry
					// so it remains visible in Agent Hub. Re-register only after a cold restart.
					if (!registered && nativeRegistry) {
						registered = nativeRegistry.register({ id: agentId, displayName: agent.name, kind: "sub", parentId: parentAgentId, sessionFile, session: null, status: "parked", history: { rootSessionId } });
					}
					if (registered && registered.sessionFile !== sessionFile) throw new Error("DevOps agent ID is owned by a different session.");
					if (registered?.session) {
						// Live `idle` sessions skip cold revival (`replayRevivedAgentStart`), so validate the contract up front.
						contractVerified = liveContractMatches(ref, registered.session);
						if (!contractVerified) throw new Error("DevOps live session contract drifted.");
						goal = await armGoal(registered.session, `${spec.prompt}\n\n${spec.resumePrompt}`);
						goalSession = registered.session;
					}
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
					if (registered?.status === "parked" && !registered.session) nativeRegistry?.unregister(agentId, registered);
				}
				resuming = false;
			}
			if (!sessionResumed && !terminalCommitted && !runController.signal.aborted) {
				if (goal) { await goal.dropGoal(); goal = undefined; goalSession = undefined; }
				observedContract = undefined;
				lastUsage = undefined;
				if (artifactsDir) {
					if (devops) spec.onSessionRef?.(null);
					await mkdir(artifactsDir, { recursive: true });
					const old = ompRegistry?.get(agentId);
					if (old && old.sessionFile === sessionFile) await releasePriorAgent(old);
					// runSubprocess opens an existing file in place, which isn't a fresh session.
					await archiveSession(sessionFile);
				}
				singleResult = await runner(subprocessSpec({ shared, spec, cwd, rootCtx, parentModel, extensions, rootSession, parentSessionFile, parentAgentId, rootSessionId, sessionFile, devops }));
			}

			if (goalError) throw goalError;
			if (devops && !goal && !terminalCommitted && !runController.signal.aborted) throw new Error("DevOps task started without an OMP goal runtime");
			for (let n = 0; devops && goal && n < getMaxGoalNudges() && !terminalCommitted && !runController.signal.aborted && singleResult?.exitCode === 0 && !singleResult?.error && !singleResult?.aborted; n++) {
				const status = goalSession?.getGoalModeState?.()?.goal?.status;
				if (status === "paused") { await goal.resumeGoal(); await enableGoalTool(goalSession); }
				const message = status === "complete" || status === "dropped" || !status
					? "Your goal has ended, but the card is still in progress. Call kanban_finish now with the appropriate status and evidence; if blocked, report the blocker with status yield."
					: goal.buildContinuationPrompt() ?? "Your goal remains unfinished. Continue the work, or drop the goal if genuinely blocked, before calling kanban_finish.";
				if (typeof runtime?.runSubagentFollowUpTurn !== "function") throw new Error("OMP task goal continuation unavailable");
				singleResult = await runtime.runSubagentFollowUpTurn({ ...shared, message });
			}

			if (devops && !terminalCommitted && !runController.signal.aborted && singleResult?.exitCode === 0 && !singleResult?.error && !singleResult?.aborted) {
				throw new Error("DevOps stopped without kanban_finish after exhausting goal continuation nudges.");
			}

			const { output: outputText, rawError } = nativeResultDetails(singleResult, terminalCommitted);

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

			const usage = resultUsage(singleResult);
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
			const sessionRef = resultSessionRef({
				resumed: sessionResumed,
				ref,
				key,
				checkpointRef,
				terminalCommitted,
				exitCode: singleResult?.exitCode,
				rawError,
				aborted: singleResult?.aborted,
				hasSessionFile: sessionFile ? await fileExists(sessionFile) : false,
				agentId,
				sessionFile,
				reportedModel: model,
				selector,
				resolvedThinkingLevel: singleResult?.resolvedThinkingLevel,
				effort: spec.effort,
				observedContract,
			});
			const outcome = runOutcome({ singleResult, terminalCommitted, signalAborted: spec.signal?.aborted, rawError });

			return {
				...outcome,
				text: outputText,
				error: outcome.error,
				sessionError: rawError,
				terminalCommitted,
				...(devops ? { sessionResumed, sessionRef } : {}),
				...(preferredUsage(lastUsage, usage) ? { usage: preferredUsage(lastUsage, usage) } : {}),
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
			if (goal) {
				try { await goal.dropGoal(); }
				catch (error) { record("task-runner", error, { cardId: spec.cardId, phase: "goal-disarm" }); }
			}
			registry.unbindAgent(agentId);
			if (spec.signal && typeof spec.signal.removeEventListener === "function") {
				spec.signal.removeEventListener("abort", onExternalAbort);
			}
		}
	}

	return { run };
}
