/**
 * Pure domain logic for task-runner session resume & contract verification.
 *
 * Separates eligibility checks, compatibility decisions, and state assembly
 * from I/O execution. No I/O, no host access, no side effects.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";

/** Documented global fallback model when neither card metadata, HERD_DEFAULT_MODEL, nor rootCtx.model provides one. */
export const DEFAULT_SPAWN_MODEL = "anthropic/claude-sonnet-4-6";

export function normalizeSpawnModel(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed && trimmed.toLowerCase() !== "default" ? trimmed : null;
}

/** Resolve the concrete spawn model once at activation/spawn boundary; never returns undefined, empty, or "default". */
export function resolveSpawnModel({ specModel, defaultModel, parentModel } = {}) {
	return normalizeSpawnModel(specModel) ?? normalizeSpawnModel(defaultModel) ?? normalizeSpawnModel(parentModel) ?? DEFAULT_SPAWN_MODEL;
}

/** SHA-256 fingerprint of a JSON-serializable value. */
export function fingerprint(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Fingerprint of the observable metadata of a tool inventory. */
export function toolFingerprint(tools) {
	return fingerprint(tools.map(({ name, description, parameters }) => [name, description, parameters]).sort(([a], [b]) => a.localeCompare(b)));
}

/** True when this spec can resume a saved session. */
export function canResumeSession({ allowResume, resumePrompt, sessionRef, agentId, sessionFile, compatibilityKey, hasSessionFile, nativeRegistry, runFollowUp }) {
	return Boolean(
		allowResume && resumePrompt && sessionRef &&
		sessionRef.agentId === agentId && sessionRef.sessionFile === sessionFile &&
		compatibilityKey && sessionRef.compatibilityKey === compatibilityKey &&
		(!nativeRegistry || sessionRef.toolFingerprint) && typeof runFollowUp === "function" && hasSessionFile,
	);
}

/** The canonical model identity from OMP's model shape, or undefined. */
export function modelIdentity(model) {
	return model ? `${model.provider}/${model.id}` : undefined;
}

/** True when a live session's model and effort match the saved contract. */
export function modelContractMatches(ref, session) {
	if (!ref) return false;
	const effort = session?.configuredThinkingLevel?.() ?? "off";
	return (ref.effort ?? "off") === effort && ref.modelIdentity === modelIdentity(session?.model);
}

/** True when all enabled tools match the saved tool fingerprint. */
export function toolContractMatches(ref, session) {
	if (!ref || typeof session?.getAllToolInfos !== "function") return false;
	const enabled = new Set(session.getEnabledToolNames?.() ?? []);
	const liveTools = session.getAllToolInfos().filter(({ name }) => enabled.has(name));
	return ref.toolFingerprint === toolFingerprint(liveTools);
}

/** Full live contract check used before reviving an idle session. */
export function liveContractMatches(ref, session) {
	return modelContractMatches(ref, session) && toolContractMatches(ref, session);
}

/** Saved contract check executed by the start-hook observer. */
export function hookContractMatches(ref, observedContract, session) {
	return ref.toolFingerprint === observedContract && (ref.effort ?? "off") === (session?.configuredThinkingLevel?.() ?? "off") && ref.modelIdentity === modelIdentity(session?.model);
}

/** Cold-resume key over the runtime, prompt, inventory, extensions, model, and effort. */
export function compatibilityKey({ runtime, agent, inventory, extensions, selector, effort }) {
	return runtime?.VERSION && inventory
		? fingerprint([runtime.VERSION, agent.systemPrompt, toolFingerprint(inventory), extensions, selector, effort])
		: null;
}

/** The persisted identity of a spawned worker. */
export function sessionCheckpoint({ agentId, sessionFile, compatibilityKey: key, model, effort, toolFingerprint: observedContract }) {
	return { agentId, sessionFile, compatibilityKey: key, model, modelIdentity: model, effort, toolFingerprint: observedContract };
}

/** The resumed/fresh session reference persisted after a successful run. */
export function resultSessionRef({ resumed, ref, key, checkpointRef, terminalCommitted, exitCode, rawError, aborted, hasSessionFile, agentId, sessionFile, reportedModel, selector, resolvedThinkingLevel, effort, observedContract }) {
	if (resumed) return ref;
	if (!key || !(terminalCommitted || (exitCode === 0 && !rawError && !aborted)) || !hasSessionFile) return null;
	return {
		...checkpointRef,
		agentId,
		sessionFile,
		compatibilityKey: key,
		model: reportedModel ?? checkpointRef?.model ?? selector ?? null,
		effort: checkpointRef?.effort ?? resolvedThinkingLevel ?? effort ?? null,
		toolFingerprint: observedContract,
	};
}

/** OMP native execution result plus the runner's terminal/abort outcome. */
export function runOutcome({ singleResult, terminalCommitted, signalAborted, rawError }) {
	return {
		ok: terminalCommitted || (singleResult?.exitCode === 0 && !rawError && !singleResult?.aborted),
		aborted: !terminalCommitted && (Boolean(singleResult?.aborted) || Boolean(signalAborted)),
		error: terminalCommitted ? null : rawError,
	};
}

export function preferredUsage(streamed, result) {
	return streamed ?? result;
}

/** OMP child definition for a DevOps or QA stage. */
export function agentDefinition(spec, resolvedModel = null) {
	const qa = spec.role === "qa";
	const model = normalizeSpawnModel(resolvedModel) ?? normalizeSpawnModel(spec.model);
	return {
		name: qa ? "kanban-qa" : "kanban-devops",
		description: spec.label,
		...(model ? { model } : {}),
		systemPrompt: qa
			? "You own independent, adversarial quality assurance. Inspect actual behavior, exercise every AI Manual Check with clean eyes, and write evidence to your card's qa/SKILL.md, then call kanban_verdict with the decision only."
			: "You own end-to-end DevOps delivery for your assigned card — implementation, build/runtime reliability, and exercising every check. Operating law (the only right workflow): immediately isolate the problem's topological critical path (your Mainline) and drive it straight through without detouring or serializing ready-now parallel work. Use the `side` channel (`kanban_propose`) as a fire-and-forget expression/signal channel — NOT work dispatch; Steward alone decides whether to dispatch cards, revise `kanban://K-xxx`, or acknowledge/dismiss (`emit: []`). Voice counter-intuitive core findings, surprising invariants, or contract tensions anytime (even on Mainline topics) while continuing to own the Mainline; for parallel-work leads, surface only genuinely orthogonal, ready-now work (executable immediately against current repo state, zero dependency on unfinished output, no file races) to multiply board throughput. There is no `side` quota: emit zero `side` items when neither applies. Never abdicate own Mainline steps, deliverables, edge cases, tough subproblems, or trivial 1–2 line edits onto `side`, and never propose premature acceptance checks, parity audits, QA/verification passes, or downstream tasks ahead of landed prerequisites (built-in post-DevOps QA owns acceptance). Write your delivery evidence to your card's devops/SKILL.md, then depart via goal (`complete` when verified, `pause` to yield, `drop` when blocked).",
		source: "project",
	};
}

/** Stable child id and Agent Hub transcript paths. */
export function sessionLayout({ spec, cwd, parentSessionFile }) {
	const devops = spec.role === "devops";
	const agentId = `${spec.cardId}-${spec.role}`;
	const sessionArtifactsDir = typeof parentSessionFile === "string" && parentSessionFile.endsWith(".jsonl")
		? parentSessionFile.slice(0, -".jsonl".length)
		: null;
	const artifactsDir = sessionArtifactsDir ?? join(cwd, ".kanban", "agent-sessions");
	return { devops, agentId, artifactsDir, sessionFile: join(artifactsDir, `${agentId}.jsonl`) };
}

/** Cold subprocess command, environment, model, and lifecycle specification. */
export function subprocessSpec({ shared, spec, cwd, rootCtx, parentModel, defaultModel, resolvedModel, extensions, rootSession, parentSessionFile, parentAgentId, rootSessionId }) {
	const model = normalizeSpawnModel(resolvedModel) ?? resolveSpawnModel({ specModel: spec.model, defaultModel, parentModel });
	return {
		...shared,
		cwd,
		task: spec.prompt,
		modelOverride: model,
		effort: spec.effort,
		parentActiveModelPattern: parentModel,
		parentActiveProvider: rootCtx?.model?.provider,
		modelRegistry: rootCtx?.modelRegistry,
		settings: rootSession?.settings,
		asyncJobManager: rootSession?.asyncJobManager,
		preloadedExtensionPaths: extensions,
		preloadedPreparedExtensions: rootSession?.preparedExtensions,
		sessionFile: parentSessionFile,
		parentAgentId,
		rootSessionId,
		parentSessionKey: rootSessionId,
		enableIrc: false,
		...(rootSession ? { enableMCP: false, enableLsp: Boolean(rootSession.getToolByName?.("lsp")) } : {}),
		keepAlive: true,
		taskDepth: 0,
	};
}

/** Extract a single finite positive number, or undefined. */
export function optionalNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Provider result usage is valid only when it is an object. */
export function resultUsage(result) {
	return result?.usage && typeof result.usage === "object" ? result.usage : undefined;
}

/** Extract the output, error, and exit status reported by the native result. */
export function nativeResultDetails(result, terminalCommitted) {
	const output = typeof result?.output === "string" ? result.output : "";
	const rawError = result?.error ?? (result?.exitCode !== 0 ? result?.stderr : null) ?? null;
	return {
		output,
		rawError,
		exitCode: result?.exitCode ?? (terminalCommitted ? 0 : 1),
	};
}
