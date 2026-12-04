// Native OMP task runner adapter (zero AgentSession prototype patching).
//
// Executes each Kanban DevOps or QA stage through OMP's native
// `runSubprocess` primitive, binding `agentId -> { role, cardId, epoch, onTerminal }`
// in ProcessRegistry so the child's loaded extension shares the live BoardStation
// and WriteLock. A terminal goal operation or QA verdict commits the board, then
// delivery of that tool result aborts the child's per-run controller to free
// concurrency slots immediately (CSP D2).

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkdir, rename, stat } from "node:fs/promises";
import { record } from "./diagnostics.mjs";
import { clearSessionQueues } from "./queue-clear.mjs";
import { agentDefinition, canResumeSession, compatibilityKey, hookContractMatches, liveContractMatches, modelIdentity, nativeResultDetails, optionalNumber, preferredUsage, resolveSpawnModel, resultSessionRef, resultUsage, runOutcome, sessionCheckpoint, sessionLayout, subprocessSpec, toolFingerprint } from "../domain/task-runner-policy.mjs";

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
	try { const info = await stat(file); return info.isFile() && info.size > 0; }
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
	getDefaultModel = null,
	// Unbounded by default, matching core DEFAULT_LIMITS.maxNudges: callers may
	// inject a finite getter to cap continuation nudges; terminal goal operations,
	// aborts, errors, and non-zero exits always terminate the loop immediately.
	getMaxGoalNudges = () => Infinity,
	getBoardCwd = null,
	runSubprocessOverride = null,
	runtime = pi?.pi,
	extensionPath = MAIN_EXTENSION_PATH,
	// Each native invocation reports its own full usage, including follow-up turns.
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

	async function run(spec, { cwd: boundCwd = null } = {}) {
		// Capture the board's canonical cwd synchronously at invocation time —
		// before the first await. The caller (engine binding closure) pins the
		// immutable per-engine project cwd; resolving it lazily after async
		// windows would race with cross-cwd engine switches.
		const capturedCwd = getBoardCwd?.(boundCwd) ?? null;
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
		// The task inherits the BOARD's canonical cwd, not whatever cwd the root
		// context happens to report. After a cross-directory resume the root
		// context can lag the engine binding, and a worker spawned into the wrong
		// directory would read/write a foreign `.kanban` store.
		const cwd = capturedCwd ?? rootCtx?.cwd ?? process.cwd();
		const parentSessionFile = rootCtx?.sessionManager?.getSessionFile?.();
		const { devops, agentId, artifactsDir, sessionFile } = sessionLayout({ spec, cwd, parentSessionFile });
		const parentAgentId = rootCtx?.agent?.id ?? runtime?.MAIN_AGENT_ID;
		const rootSessionId = rootCtx?.sessionManager?.getSessionId?.();
		const manager = rootCtx?.sessionManager;
		const owner = { manager, sessionId: rootSessionId, file: parentSessionFile };
		const reportTurn = async (result) => {
			const usage = resultUsage(result);
			if (usage) {
				try { await onUsage?.({ owner, agentId, usage }); }
				catch (error) { record("task-runner", error, { phase: "usage-result", agentId }); }
			}
			return result;
		};
		let sessionResumed = false;
		const runController = new AbortController();
		let terminalTool;
		let terminalCommitted = false;
		const ompRegistry = runtime?.AgentRegistry?.global();
		const lifecycle = runtime?.AgentLifecycleManager?.global();
		let nativeStarted = false;
		let liveSession;
		let liveAgent;
		let abortPromise;
		let nativeRefAtAbort;
		let stopped = false;

		const abortLive = () => {
			nativeRefAtAbort ??= nativeStarted ? ompRegistry?.get(agentId) : undefined;
			const session = nativeRefAtAbort?.session ?? liveSession;
			const agent = session?.agent ?? liveAgent;
			clearSessionQueues(session, agent);
			if (abortPromise || (!session?.abort && !agent?.abort)) return;
			try {
				abortPromise = Promise.resolve(session?.abort ? session.abort() : agent.abort()).catch(reportAbort);
			} catch (error) { reportAbort(error); }
		};
		const reportAbort = (error) => record("task-runner", error, { cardId: spec.cardId, phase: "abort" });
		const abortRun = (reason) => {
			stopped = true;
			abortLive();
			runController.abort(reason);
		};
		const onExternalAbort = () => {
			registry.unbindAgent(agentId, binding);
			abortRun(spec.signal.reason ?? "KANBAN_ABORT");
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

		const onTerminal = (name) => {
			terminalTool = name;
			terminalCommitted = true;
			registry.detachAgentSession?.(binding);
			clearSessionQueues(liveSession, liveAgent);
		};
		const onToolDelivered = (name, isError) => {
			if (terminalTool && name === terminalTool && !isError) {
				terminalTool = undefined;
				// OMP emits tool_execution_end before appending the result message.
				setImmediate(() => runController.abort("KANBAN_TERMINAL"));
			}
		};

		let resuming = false;
		let observedContract;
		let lastUsage;
		let checkpointRef;
		let admitted = false;
		let followUpReady = false;
		let contractVerified = false;
		let goal;
		let goalError;
		let key;
		let resumeController;
		const ref = spec.sessionRef;
		const binding = {
			role: spec.role,
			cardId: spec.cardId,
			epoch: spec.epoch,
			subscriberId: spec.id,
			onSuperseded: () => abortRun("KANBAN_SUPERSEDED"),
			isActive: () => !runController.signal.aborted && !terminalCommitted && (spec.isActive?.() ?? true),
			accepts(ctx) {
				const session = nativeStarted ? ompRegistry?.get(agentId)?.session : null;
				return !session?.sessionManager || !ctx?.sessionManager || session.sessionManager === ctx.sessionManager;
			},
			resumes(key) { return resuming && ompRegistry?.get(agentId)?.session?.sessionManager === key; },
			onAgent(agent, session) {
				liveAgent = agent;
				liveSession = session;
				if (stopped) abortLive();
			},
			onTerminal,
			onToolDelivered,
			preserveTools: Boolean(runtime?.AgentRegistry),
			get resuming() { return resuming; },
			onAdmission() {
				if (!binding.isActive() || admitted || (resuming && (!followUpReady || resumeController.signal.aborted))) return;
				admitted = true;
				if (devops) spec.onContextManifest?.(spec.contextManifest);
				else spec.onContextManifest?.(spec.contextManifest, spec.chronicleCursor, resuming ? ref : checkpointRef ?? null);
			},
			async onContract(tools, session) {
				if (!binding.isActive()) return;
				if (devops && !goal && !goalError) {
					try {
						goal = await armGoal(session, resuming ? spec.resumePrompt : spec.prompt);
					}
					catch (error) { goalError = error; runController.abort("KANBAN_GOAL_UNAVAILABLE"); }
				}
				if (!binding.isActive()) return;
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
					if (devops) spec.onSessionRef?.(checkpointRef);
				}
			},
			onUsage(usage) { lastUsage = usage; },
		};
		registry.bindAgent(agentId, binding);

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
			const defaultModel = typeof getDefaultModel === "function" ? getDefaultModel() : getDefaultModel;
			const resolvedModel = resolveSpawnModel({ specModel: spec.model, defaultModel, parentModel });
			const agent = agentDefinition(spec, resolvedModel);
			const selector = resolvedModel;
			const inventory = pi?.getAllTools?.();
			const extensions = extensionPath ? [extensionPath] : undefined;
			key = compatibilityKey({ runtime, agent, inventory, extensions, selector, effort: spec.effort });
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
				},
				onToolResult(toolResult) {
					const name = toolResult?.tool ?? toolResult?.toolName;
					onToolDelivered(name, toolResult?.isError);
					spec.onLog?.({
						type: "tool",
						toolName: name ?? "unknown",
						isError: Boolean(toolResult?.isError),
						text: typeof toolResult?.text === "string" ? toolResult.text.slice(0, 1200) : "",
					});
				},
			};
			const releasePriorAgent = async (prior) => {
				if (!prior || !ompRegistry) return;
				if (lifecycle) {
					await lifecycle.release(agentId, prior);
				} else if (prior.session) {
					await prior.session.dispose();
					ompRegistry.unregister(agentId, prior);
				}
				const current = ompRegistry.get(agentId);
				if (current === prior && !current.session) ompRegistry.unregister(agentId, current);
			};
			const resumeCandidate = canResumeSession({
				allowResume: spec.allowResume,
				resumePrompt: spec.resumePrompt,
				sessionRef: ref,
				agentId,
				sessionFile,
				compatibilityKey: key,
				hasSessionFile: true,
				nativeRegistry: ompRegistry,
				runFollowUp: runtime?.runSubagentFollowUpTurn,
			});
			const canResume = resumeCandidate && await fileExists(sessionFile);
			let singleResult;
			if (canResume && !runController.signal.aborted) {
				resuming = true;
				resumeController = new AbortController();
				let registered;
				try {
					nativeStarted = true;
					registered = ompRegistry?.get(agentId);
					// A kept-alive task agent stays `idle` or `parked` in AgentRegistry
					// so it remains visible in Agent Hub. Re-register only after a cold restart.
					if (!registered && ompRegistry) {
						registered = ompRegistry.register({ id: agentId, displayName: agent.name, kind: "sub", parentId: parentAgentId, sessionFile, session: null, status: "parked", history: { rootSessionId } });
					}
					if (registered && registered.sessionFile !== sessionFile) throw new Error("Task agent ID is owned by a different session.");
					if (registered?.session) {
						// Live `idle` sessions skip cold revival (`replayRevivedAgentStart`), so validate the contract up front.
						contractVerified = liveContractMatches(ref, registered.session);
						if (!contractVerified) throw new Error("Live task session contract drifted.");
						if (devops) goal = await armGoal(registered.session, spec.resumePrompt);
					}
					runController.signal.throwIfAborted();
					singleResult = await reportTurn(await runtime.runSubagentFollowUpTurn({ ...shared, signal: AbortSignal.any([runController.signal, resumeController.signal]), get message() {
						// OMP reads the message after reviving the session and replaying its start hooks.
						runController.signal.throwIfAborted();
						if (ompRegistry && !contractVerified) throw new Error("Task revival did not validate the saved contract.");
						resumeController.signal.throwIfAborted();
						followUpReady = true;
						return spec.resumePrompt;
					} }));
					sessionResumed = !resumeController.signal.aborted && (terminalCommitted || (singleResult?.exitCode === 0 && !singleResult?.error && !singleResult?.aborted));
				} catch (error) {
					record("task-runner", error, { cardId: spec.cardId, phase: "revive" });
					if (!runController.signal.aborted && registered?.status === "parked" && !registered.session) ompRegistry?.unregister(agentId, registered);
				}
				resuming = false;
			}
			if (!sessionResumed && !terminalCommitted && !runController.signal.aborted) {
				admitted = false;
				spec.onContextManifest?.(null, null, null);
				if (goal) { await goal.dropGoal(); goal = undefined; }
				observedContract = undefined;
				lastUsage = undefined;
				if (devops) spec.onSessionRef?.(null);
				await mkdir(artifactsDir, { recursive: true });
				const old = ompRegistry?.get(agentId);
				if (old && old.sessionFile === sessionFile) await releasePriorAgent(old);
				nativeStarted = false;
				liveSession = liveAgent = undefined;
				runController.signal.throwIfAborted();
				// runSubprocess opens an existing file in place, which isn't a fresh session.
				await archiveSession(sessionFile);
				runController.signal.throwIfAborted();
				nativeStarted = true;
				singleResult = await reportTurn(await runner(subprocessSpec({ shared, spec, cwd, rootCtx, parentModel, defaultModel, resolvedModel, extensions, rootSession, parentSessionFile, parentAgentId, rootSessionId })));
			}

			if (goalError) throw goalError;
			if (devops && !goal && !terminalCommitted && !runController.signal.aborted) throw new Error("DevOps task started without an OMP goal runtime");
			for (let n = 0; devops && goal && n < getMaxGoalNudges() && !terminalCommitted && !runController.signal.aborted && singleResult?.exitCode === 0 && !singleResult?.error && !singleResult?.aborted; n++) {
				const message = goal.buildContinuationPrompt() ?? "Continue the assigned card and depart using goal(complete), goal(pause), or goal(drop).";
				if (typeof runtime?.runSubagentFollowUpTurn !== "function") throw new Error("OMP task goal continuation unavailable");
				singleResult = await reportTurn(await runtime.runSubagentFollowUpTurn({ ...shared, get message() {
					runController.signal.throwIfAborted();
					return message;
				} }));
			}

			if (devops && !terminalCommitted && !runController.signal.aborted && singleResult?.exitCode === 0 && !singleResult?.error && !singleResult?.aborted) {
				throw new Error("DevOps stopped without a terminal goal operation after exhausting continuation nudges.");
			}

			const { output: outputText, rawError } = nativeResultDetails(singleResult, terminalCommitted);

			spec.onLog?.({
				type: "stage_end",
				stage: spec.stage,
				epoch: spec.epoch,
				terminalCommitted,
				sessionResumed,
				exitCode: terminalCommitted ? 0 : singleResult?.exitCode ?? 1,
				error: terminalCommitted ? null : rawError,
				text: outputText.slice(0, 2000),
			});

			if (terminalCommitted || singleResult?.aborted || spec.signal?.aborted) {
				// Real OMP SingleResult/ExtensionContext expose no `.session`/`.agent`, so this is a graceful no-op there (OMP's own abort path runs `clearQueue`).
				clearSessionQueues(singleResult?.session, singleResult?.agent ?? singleResult?.session?.agent);
			}

			const usage = resultUsage(singleResult);
			const reportedModel = singleResult?.resolvedModel ?? singleResult?.model;
			const model = typeof reportedModel === "string" && reportedModel ? reportedModel : undefined;
			const contextWindow = optionalNumber(singleResult?.contextWindow);
			const sessionRef = stopped ? null : resultSessionRef({
				resumed: sessionResumed,
				ref,
				key,
				checkpointRef,
				terminalCommitted,
				exitCode: singleResult?.exitCode,
				rawError,
				aborted: singleResult?.aborted,
				hasSessionFile: await fileExists(sessionFile),
				agentId,
				sessionFile,
				reportedModel: model,
				selector,
				resolvedThinkingLevel: singleResult?.resolvedThinkingLevel,
				effort: spec.effort,
				observedContract,
			});
			const outcome = runOutcome({ singleResult, terminalCommitted, signalAborted: stopped, rawError });

			return {
				...outcome,
				text: outputText,
				error: outcome.error,
				sessionError: terminalCommitted ? null : rawError,
				terminalCommitted,
				sessionResumed, sessionRef,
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
				sessionResumed,
				error: terminalCommitted ? null : message,
			});
			return {
				ok: terminalCommitted,
				aborted: !terminalCommitted && stopped,
				text: "",
				error: terminalCommitted ? null : message,
				sessionError: terminalCommitted ? null : message,
				terminalCommitted,
				sessionResumed,
			};
		} finally {
			registry.unbindAgent(agentId, binding);
			if (goal) {
				try { await goal.dropGoal(); }
				catch (error) { record("task-runner", error, { cardId: spec.cardId, phase: "goal-disarm" }); }
			}
			if (stopped && nativeStarted) {
				const prior = nativeRefAtAbort ?? (!registry.bindingOf?.(agentId) ? ompRegistry?.get(agentId) : undefined);
				await abortPromise;
				if (prior && prior.sessionFile === sessionFile) {
					try {
						if (lifecycle) await lifecycle.release(agentId, prior);
						else {
							await prior.session?.dispose?.();
							ompRegistry.unregister(agentId, prior);
						}
					} catch (error) { reportAbort(error); }
				}
			}
			if (spec.signal) {
				spec.signal.removeEventListener("abort", onExternalAbort);
			}
		}
	}

	return { run };
}
