// Native OMP task runner adapter for Herdchestra 3 Workers (`W-xxx`).
//
// Zero `.kanban/` sidecar directory: child session transcripts live under OMP's
// official session artifacts directory (`<sessionFile without .jsonl>/`) or an
// ephemeral `os.tmpdir()` directory in standalone tests.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	agentDefinition,
	canResumeSession,
	compatibilityKey,
	hookContractMatches,
	liveContractMatches,
	modelIdentity,
	nativeResultDetails,
	optionalNumber,
	preferredUsage,
	resolveSpawnModel,
	resultSessionRef,
	resultUsage,
	runOutcome,
	sessionCheckpoint,
	sessionLayout,
	subprocessSpec,
	toolFingerprint,
} from "../domain/task-runner-policy.mjs";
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

async function fileExists(file) {
	try {
		const info = await stat(file);
		return info.isFile() && info.size > 0;
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}

async function archiveSession(file) {
	const archived = `${file}.${randomUUID()}.previous`;
	for (const suffix of ["", ".tombstone"]) {
		try {
			await rename(file + suffix, archived + suffix);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
}

export async function hasRunSubprocess(pi, override = null) {
	return typeof (override ?? (await resolveRunSubprocess(pi))) === "function";
}

function fallbackSessionDir(cwd) {
	const digest = createHash("sha256").update(String(cwd ?? process.cwd())).digest("hex").slice(0, 16);
	return path.join(os.tmpdir(), "herdchestra3-sessions", `${process.pid}-${digest}`);
}

export function createTaskRunner({
	pi,
	registry,
	getRootContext,
	getDefaultModel = null,
	getMaxGoalNudges = () => Infinity,
	getBoardCwd = null,
	runSubprocessOverride = null,
	runtime = pi?.pi,
	extensionPath = MAIN_EXTENSION_PATH,
	onUsage = null,
}) {
	let launchSeq = 0;

	async function enableGoalTool(session) {
		if (typeof session.getEnabledToolNames !== "function" || typeof session.setActiveToolsByName !== "function") return;
		const names = session.getEnabledToolNames().filter((name) => name !== "todo");
		if (!names.includes("goal")) await session.setActiveToolsByName([...names, "goal"]);
		if (!session.getEnabledToolNames().includes("goal")) {
			throw new Error("OMP goal tool unavailable for Worker session");
		}
	}

	async function armGoal(session, objective) {
		const goal = session?.goalRuntime;
		if (!goal?.createGoal || !goal?.dropGoal || !goal?.buildContinuationPrompt) {
			throw new Error("OMP task goal runtime unavailable");
		}
		await goal.dropGoal();
		await goal.createGoal({ objective });
		try {
			await enableGoalTool(session);
		} catch (error) {
			await goal.dropGoal();
			throw error;
		}
		return goal;
	}

	async function run(spec, { cwd: boundCwd = null, engine = null } = {}) {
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
		const cwd = capturedCwd ?? rootCtx?.cwd ?? process.cwd();
		const parentSessionFile = rootCtx?.sessionManager?.getSessionFile?.();
		const workerId = spec.workerId;
		const { agentId, artifactsDir, sessionFile } = sessionLayout({
			spec,
			parentSessionFile,
			fallbackArtifactsDir: fallbackSessionDir(cwd),
		});
		const parentAgentId = rootCtx?.agent?.id ?? runtime?.MAIN_AGENT_ID;
		const rootSessionId = rootCtx?.sessionManager?.getSessionId?.();
		const manager = rootCtx?.sessionManager;
		const owner = { manager, sessionId: rootSessionId, file: parentSessionFile };
		const reportTurn = async (result) => {
			const usage = resultUsage(result);
			if (usage) {
				try {
					await onUsage?.({ owner, agentId, usage });
				} catch (error) {
					record("task-runner", error, { phase: "usage-result", agentId });
				}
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

		const reportAbort = (error) => record("task-runner", error, { workerId, phase: "abort" });
		const abortLive = () => {
			nativeRefAtAbort ??= nativeStarted ? ompRegistry?.get(agentId) : undefined;
			const session = nativeRefAtAbort?.session ?? liveSession;
			const agent = session?.agent ?? liveAgent;
			clearSessionQueues(session, agent);
			if (abortPromise || (!session?.abort && !agent?.abort)) return;
			try {
				abortPromise = Promise.resolve(session?.abort ? session.abort() : agent.abort()).catch(reportAbort);
			} catch (error) {
				reportAbort(error);
			}
		};
		const abortRun = (reason) => {
			stopped = true;
			abortLive();
			runController.abort(reason);
		};
		const onExternalAbort = () => {
			registry.unbindAgent(agentId, binding);
			abortRun(spec.signal.reason ?? "TODO_ABORT");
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
				setImmediate(() => runController.abort("TODO_TERMINAL"));
			}
		};

		let resuming = false;
		let observedContract;
		let lastUsage;
		let lastAssistantText = null;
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
			role: "worker",
			workerId,
			cardId: workerId,
			epoch: spec.epoch,
			todos: Array.isArray(spec.todos) ? [...spec.todos] : [],
			subscriberId: spec.id,
			sessionKey: workerId,
			engine,
			onSuperseded: () => abortRun("TODO_SUPERSEDED"),
			isActive: () => !runController.signal.aborted && !terminalCommitted && (spec.isActive?.() ?? true),
			accepts(ctx) {
				const session = nativeStarted ? ompRegistry?.get(agentId)?.session : null;
				return !session?.sessionManager || !ctx?.sessionManager || session.sessionManager === ctx.sessionManager;
			},
			resumes(mgrKey) {
				return resuming && ompRegistry?.get(agentId)?.session?.sessionManager === mgrKey;
			},
			onAgent(agent, session) {
				liveAgent = agent;
				liveSession = session;
				if (stopped) abortLive();
			},
			onTerminal,
			onToolDelivered,
			onAssistantText(text) {
				if (typeof text === "string" && text.trim()) lastAssistantText = text;
			},
			get lastAssistantText() {
				return lastAssistantText;
			},
			preserveTools: Boolean(runtime?.AgentRegistry),
			get resuming() {
				return resuming;
			},
			onAdmission() {
				if (!binding.isActive() || admitted || (resuming && (!followUpReady || resumeController.signal.aborted))) return;
				admitted = true;
				spec.onContextManifest?.(spec.contextManifest);
			},
			async onContract(tools, session) {
				if (!binding.isActive()) return;
				if (!goal && !goalError) {
					try {
						goal = await armGoal(session, resuming ? spec.resumePrompt : spec.prompt);
					} catch (error) {
						goalError = error;
						runController.abort("TODO_GOAL_UNAVAILABLE");
					}
				}
				if (!binding.isActive()) return;
				const enabled = session?.getEnabledToolNames?.();
				const inventory = enabled && session?.getAllToolInfos?.();
				observedContract = toolFingerprint(inventory ? inventory.filter(({ name }) => enabled.includes(name)) : tools);
				const effort = session?.configuredThinkingLevel?.() ?? "off";
				const identity = modelIdentity(session?.model);
				if (resuming) {
					contractVerified = hookContractMatches(ref, observedContract, session);
					if (!contractVerified) resumeController.abort("TODO_INCOMPATIBLE_CONTRACT");
				} else if (key && identity && !checkpointRef) {
					checkpointRef = sessionCheckpoint({
						agentId,
						sessionFile,
						compatibilityKey: key,
						model: identity,
						effort,
						toolFingerprint: observedContract,
					});
					spec.onSessionRef?.(checkpointRef);
				}
			},
			onUsage(usage) {
				lastUsage = usage;
			},
		};
		registry.bindAgent(agentId, binding);

		spec.onLog?.({
			type: "stage_start",
			role: "worker",
			epoch: spec.epoch,
			label: spec.label,
		});

		const index = launchSeq++;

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
					spec.onLog?.({
						type: "progress",
						status: progress?.status ?? "running",
						currentTool: progress?.currentTool ?? null,
						tokens: progress?.tokens ?? 0,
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
			const canResume = resumeCandidate && (await fileExists(sessionFile));
			let singleResult;

			if (canResume && !runController.signal.aborted) {
				resuming = true;
				resumeController = new AbortController();
				let registered;
				try {
					nativeStarted = true;
					registered = ompRegistry?.get(agentId);
					if (!registered && ompRegistry) {
						registered = ompRegistry.register({
							id: agentId,
							displayName: agent.name,
							kind: "sub",
							parentId: parentAgentId,
							sessionFile,
							session: null,
							status: "parked",
							history: { rootSessionId },
						});
					}
					if (registered && registered.sessionFile !== sessionFile) {
						throw new Error("Task agent ID is owned by a different session.");
					}
					if (registered?.session) {
						contractVerified = liveContractMatches(ref, registered.session);
						if (!contractVerified) throw new Error("Live task session contract drifted.");
						goal = await armGoal(registered.session, spec.resumePrompt);
					}
					runController.signal.throwIfAborted();
					singleResult = await reportTurn(
						await runtime.runSubagentFollowUpTurn({
							...shared,
							signal: AbortSignal.any([runController.signal, resumeController.signal]),
							get message() {
								runController.signal.throwIfAborted();
								if (ompRegistry && !contractVerified) {
									throw new Error("Task revival did not validate the saved contract.");
								}
								resumeController.signal.throwIfAborted();
								followUpReady = true;
								return spec.resumePrompt;
							},
						}),
					);
					sessionResumed =
						!resumeController.signal.aborted &&
						(terminalCommitted || (singleResult?.exitCode === 0 && !singleResult?.error && !singleResult?.aborted));
				} catch (error) {
					record("task-runner", error, { workerId, phase: "revive" });
					if (!runController.signal.aborted && registered?.status === "parked" && !registered.session) {
						ompRegistry?.unregister(agentId, registered);
					}
				}
				resuming = false;
			}

			if (!sessionResumed && !terminalCommitted && !runController.signal.aborted) {
				admitted = false;
				spec.onContextManifest?.(null);
				if (goal) {
					await goal.dropGoal();
					goal = undefined;
				}
				observedContract = undefined;
				lastUsage = undefined;
				spec.onSessionRef?.(null);
				await mkdir(artifactsDir, { recursive: true });
				const old = ompRegistry?.get(agentId);
				if (old && old.sessionFile === sessionFile) await releasePriorAgent(old);
				nativeStarted = false;
				liveSession = liveAgent = undefined;
				runController.signal.throwIfAborted();
				await archiveSession(sessionFile);
				runController.signal.throwIfAborted();
				nativeStarted = true;
				singleResult = await reportTurn(
					await runner(
						subprocessSpec({
							shared,
							spec,
							cwd,
							rootCtx,
							parentModel,
							defaultModel,
							resolvedModel,
							extensions,
							rootSession,
							parentSessionFile,
							parentAgentId,
							rootSessionId,
						}),
					),
				);
			}

			if (goalError) throw goalError;
			if (!goal && !terminalCommitted && !runController.signal.aborted) {
				throw new Error("Worker task started without an OMP goal runtime");
			}
			for (
				let n = 0;
				goal &&
				n < getMaxGoalNudges() &&
				!terminalCommitted &&
				!runController.signal.aborted &&
				singleResult?.exitCode === 0 &&
				!singleResult?.error &&
				!singleResult?.aborted;
				n++
			) {
				const message =
					goal.buildContinuationPrompt() ??
					"Continue assigned Todos, submit concrete evidence via todo_side, and depart using goal(complete), goal(pause), or goal(drop).";
				if (typeof runtime?.runSubagentFollowUpTurn !== "function") {
					throw new Error("OMP task goal continuation unavailable");
				}
				singleResult = await reportTurn(
					await runtime.runSubagentFollowUpTurn({
						...shared,
						get message() {
							runController.signal.throwIfAborted();
							return message;
						},
					}),
				);
			}

			if (
				!terminalCommitted &&
				!runController.signal.aborted &&
				singleResult?.exitCode === 0 &&
				!singleResult?.error &&
				!singleResult?.aborted
			) {
				throw new Error("Worker stopped without a terminal goal operation after exhausting continuation nudges.");
			}

			const { output: outputText, rawError } = nativeResultDetails(singleResult, terminalCommitted);

			spec.onLog?.({
				type: "stage_end",
				role: "worker",
				epoch: spec.epoch,
				terminalCommitted,
				sessionResumed,
				exitCode: terminalCommitted ? 0 : (singleResult?.exitCode ?? 1),
				error: terminalCommitted ? null : rawError,
				text: outputText.slice(0, 2000),
			});

			if (terminalCommitted || singleResult?.aborted || spec.signal?.aborted) {
				clearSessionQueues(singleResult?.session, singleResult?.agent ?? singleResult?.session?.agent);
			}

			const usage = resultUsage(singleResult);
			const reportedModel = singleResult?.resolvedModel ?? singleResult?.model;
			const model = typeof reportedModel === "string" && reportedModel ? reportedModel : undefined;
			const contextWindow = optionalNumber(singleResult?.contextWindow);
			const sessionRef = stopped
				? null
				: resultSessionRef({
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
				text: outputText || lastAssistantText || "",
				error: outcome.error,
				sessionError: terminalCommitted ? null : rawError,
				terminalCommitted,
				sessionResumed,
				sessionRef,
				...(preferredUsage(lastUsage, usage) ? { usage: preferredUsage(lastUsage, usage) } : {}),
				...(model ? { model } : {}),
				...(contextWindow ? { contextWindow } : {}),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!terminalCommitted) record("task-runner", error, { workerId });
			spec.onLog?.({
				type: "stage_end",
				role: "worker",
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
				try {
					await goal.dropGoal();
				} catch (error) {
					record("task-runner", error, { workerId, phase: "goal-disarm" });
				}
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
					} catch (error) {
						reportAbort(error);
					}
				}
			}
			if (spec.signal) {
				spec.signal.removeEventListener("abort", onExternalAbort);
			}
		}
	}

	return { run };
}
