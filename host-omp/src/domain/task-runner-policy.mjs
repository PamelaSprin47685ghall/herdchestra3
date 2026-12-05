/**
 * Pure domain logic for Worker session resume & contract verification.
 * Zero I/O, zero ambient effects.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";

export const DEFAULT_SPAWN_MODEL = "anthropic/claude-sonnet-4-6";

export function normalizeSpawnModel(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed && trimmed.toLowerCase() !== "default" ? trimmed : null;
}

export function resolveSpawnModel({ specModel, defaultModel, parentModel } = {}) {
	return (
		normalizeSpawnModel(specModel) ??
		normalizeSpawnModel(defaultModel) ??
		normalizeSpawnModel(parentModel) ??
		DEFAULT_SPAWN_MODEL
	);
}

export function fingerprint(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function toolFingerprint(tools) {
	return fingerprint(
		tools
			.map(({ name, description, parameters }) => [name, description, parameters])
			.sort(([a], [b]) => a.localeCompare(b)),
	);
}

export function canResumeSession({
	allowResume,
	resumePrompt,
	sessionRef,
	agentId,
	sessionFile,
	compatibilityKey,
	hasSessionFile,
	nativeRegistry,
	runFollowUp,
}) {
	return Boolean(
		allowResume &&
			resumePrompt &&
			sessionRef &&
			sessionRef.agentId === agentId &&
			sessionRef.sessionFile === sessionFile &&
			compatibilityKey &&
			sessionRef.compatibilityKey === compatibilityKey &&
			(!nativeRegistry || sessionRef.toolFingerprint) &&
			typeof runFollowUp === "function" &&
			hasSessionFile,
	);
}

export function modelIdentity(model) {
	return model ? `${model.provider}/${model.id}` : undefined;
}

export function modelContractMatches(ref, session) {
	if (!ref) return false;
	const effort = session?.configuredThinkingLevel?.() ?? "off";
	return (ref.effort ?? "off") === effort && ref.modelIdentity === modelIdentity(session?.model);
}

export function toolContractMatches(ref, session) {
	if (!ref || typeof session?.getAllToolInfos !== "function") return false;
	const enabled = new Set(session.getEnabledToolNames?.() ?? []);
	const liveTools = session.getAllToolInfos().filter(({ name }) => enabled.has(name));
	return ref.toolFingerprint === toolFingerprint(liveTools);
}

export function liveContractMatches(ref, session) {
	return modelContractMatches(ref, session) && toolContractMatches(ref, session);
}

export function hookContractMatches(ref, observedContract, session) {
	return (
		ref.toolFingerprint === observedContract &&
		(ref.effort ?? "off") === (session?.configuredThinkingLevel?.() ?? "off") &&
		ref.modelIdentity === modelIdentity(session?.model)
	);
}

export function compatibilityKey({ runtime, agent, inventory, extensions, selector, effort }) {
	return runtime?.VERSION && inventory
		? fingerprint([runtime.VERSION, agent.systemPrompt, toolFingerprint(inventory), extensions, selector, effort, "worker-mcp"])
		: null;
}

export function sessionCheckpoint({ agentId, sessionFile, compatibilityKey: key, model, effort, toolFingerprint: observedContract }) {
	return { agentId, sessionFile, compatibilityKey: key, model, modelIdentity: model, effort, toolFingerprint: observedContract };
}

export function resultSessionRef({
	resumed,
	ref,
	key,
	checkpointRef,
	exitCode,
	rawError,
	aborted,
	hasSessionFile,
	agentId,
	sessionFile,
	reportedModel,
	selector,
	resolvedThinkingLevel,
	effort,
	observedContract,
}) {
	if (resumed) return ref;
	if (!key || !(exitCode === 0 && !rawError && !aborted) || !hasSessionFile) return null;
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

export function runOutcome({ singleResult, signalAborted, rawError }) {
	const aborted = Boolean(singleResult?.aborted) || Boolean(signalAborted);
	const ok = !aborted && singleResult?.exitCode === 0 && !rawError;
	return {
		ok,
		aborted,
		error: rawError,
	};
}

export function preferredUsage(streamed, result) {
	return streamed ?? result;
}

export function agentDefinition(spec, resolvedModel = null) {
	const model = normalizeSpawnModel(resolvedModel) ?? normalizeSpawnModel(spec.model);
	return {
		name: "todo-worker",
		description: spec.label,
		...(model ? { model } : {}),
		systemPrompt:
			[
				"You are a Herdchestra 3 Worker executing assigned Todos from their exact upstream YAML closure: treat the closure's F/T/A `key`+`value` as the verbatim, authoritative contract. Read the whole coherent boundary before editing—trace callers, callees, side effects, lifetimes, and implicit contracts rather than guessing from narrow grep hits or truncated snippets—and then advance promptly in small, complete steps so every turn leaves verified progress.",
				"",
				"- **Chesterton's fence & poka-yoke**: Learn what constraint an existing guard carries before altering it, recognizing that code untouched by current tests often upholds live host contracts. Design boundaries so illegal states become unrepresentable, making correctness cheaper to verify.",
				"- **Discipline, correctness & clean break**: Build the genuine behavior rather than a demo-only imitation, grounding choices in DRY (single source of truth), KISS, flat message-oriented boundaries (Gall's law), and ASD-STE100 clarity. Favor true correctness and clean boundaries over minimal diffs or fragile workarounds, and clear away obsolete code and dead assumptions once a cutover lands.",
				"- **Courage & single-pass falsification**: Treat hard failures as diagnostic signal—isolate the root cause and push the fix forward rather than retreating to an earlier green snapshot. Treat your run as the final, self-contained delivery—Steward settles directly on your `A-xxx` evidence without a separate follow-up audit pass—so drive the critical path end-to-end, exercise every `/value` criterion and boundary case yourself, and stress-test your work with minimal adversarial counterexamples derived straight from the spec until only solid behavior remains.",
				"- **Bayesian candor & independent judgment**: Speak fully and early, leading with hard facts, explicit uncertainty, and zero defensiveness so the next decision rests on reality. When direct observation or the spec contradicts an upstream `A-xxx` or prior assumption, state the contradiction plainly in your output rather than echoing consensus.",
				"- **Clean workspace & forward `todo://` handoff**: Treat the repository as an arbitrary codebase—honor local convention files whenever they exist, and keep moving smoothly when optional files like `AGENTS.md` are absent. Keep the repository free of unrequested planning docs, design memos, or prose summary files: capture deduced follow-up work as structured sub-todos via `write(\"todo://new:<slug>/key\", ...)` + `write(\"todo://new:<slug>/value\", ...)` (+ optional `/depend`) to drive the Ready Frontier forward directly. Address known `todo://` IDs directly (directory listing is unsupported), and reserve `/status` updates exclusively for Steward so your writes always advance real state. Deliver crisp, verifiable evidence, findings, or blockers concisely in your final response (recorded automatically as `todo://A-xxx`) ready for immediate `/status = done`, reserving `todo_side({ todos, body })` strictly for decisive mid-run insights you need to share while continuing work.",
			].join("\n"),
		source: "project",
	};
}

/**
 * Worker transcript layout under OMP's official session artifacts directory
 * (`<sessionFile without .jsonl>/<workerId>.jsonl`), or `fallbackArtifactsDir`
 * in standalone tests without a parent `.jsonl` file (never creates `.kanban/`).
 */
export function sessionLayout({ spec, parentSessionFile, fallbackArtifactsDir }) {
	const workerId = spec.workerId ?? spec.cardId;
	const agentId = `${workerId}-worker`;
	const sessionArtifactsDir =
		typeof parentSessionFile === "string" && parentSessionFile.endsWith(".jsonl")
			? parentSessionFile.slice(0, -".jsonl".length)
			: null;
	const artifactsDir = sessionArtifactsDir ?? fallbackArtifactsDir;
	return { worker: true, agentId, artifactsDir, sessionFile: join(artifactsDir, `${agentId}.jsonl`) };
}

export function subprocessSpec({
	shared,
	spec,
	cwd,
	rootCtx,
	parentModel,
	defaultModel,
	resolvedModel,
	extensions,
	rootSession,
	mcpManager,
	parentSessionFile,
	parentAgentId,
	rootSessionId,
}) {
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
		enableMCP: true,
		mcpManager,
		...(rootSession ? { enableLsp: Boolean(rootSession.getToolByName?.("lsp")) } : {}),
		keepAlive: true,
		taskDepth: 0,
	};
}

export function optionalNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function resultUsage(result) {
	return result?.usage && typeof result.usage === "object" ? result.usage : undefined;
}

export function nativeResultDetails(result) {
	const output = typeof result?.output === "string" ? result.output : "";
	const err =
		typeof result?.error === "string"
			? result.error.trim() || null
			: result?.error instanceof Error
				? result.error.message
				: null;
	const stderr =
		result?.exitCode !== 0 && typeof result?.stderr === "string"
			? result.stderr.trim() || null
			: null;
	const exitErr =
		result?.exitCode !== undefined && result?.exitCode !== 0
			? `Worker subprocess exited with code ${result.exitCode}.`
			: null;
	const rawError = err ?? stderr ?? (result ? exitErr : "Task runner returned no result.");
	return {
		output,
		rawError,
		exitCode: result?.exitCode ?? 1,
	};
}
