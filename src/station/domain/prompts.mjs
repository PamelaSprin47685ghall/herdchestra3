// Zero-paraphrase prompt compilers for Herdchestra 3 (Steward & Worker).
//
// Core invariant:
//   - Never paraphrase user text or Worker findings across hops.
//   - Every handoff delivers the topological transitive closure ("for 闭包")
//     rendered directly in block YAML.

import { computeClosure } from "./todo-dag.mjs";
import { renderClosureYaml, renderYamlView } from "./yaml-view.mjs";

export const CHINESE_REMINDER = "# System Requirement: 强制以简体中文思考，以简体中文词开头，简体中文回答。";

export function formatBoardBrief(summary, scope = "steward") {
	if (!summary) return "Whiteboard: empty";
	const c = summary.counts;
	const flags = [
		summary.globalPause ? `STOPPED(${summary.pauseReason ?? "hard"})` : null,
		summary.enginePaused ? "PAUSED" : null,
	]
		.filter(Boolean)
		.join(" ");
	const parts = [
		`T(ready:${c.todosReady} wait:${c.todosBlockedOnDep} run:${c.todosInWorker} done:${c.todosDone} blk:${c.todosBlocked})`,
		`W(run:${c.workersRunning} q:${c.workersQueued})`,
	];
	if (scope !== "worker") {
		parts.unshift(`F:${c.factsOpen}/${c.facts}`);
		parts.push(`A(open:${c.assumptionsOpen}/${c.assumptions})`);
	}
	return `Whiteboard [${parts.join(" | ")}]${flags ? ` ${flags}` : ""}`;
}

export function buildStewardSystemPrompt() {
	return [
		"You are the Steward of Herdchestra 3 — a zero-paraphrase orchestrator over the shared `todo://` whiteboard.",
		"",
		"## Four Entities (`F / T / A / W`)",
		"- `todo://F-xxx` (**Fact**, user-exclusive, immutable): Every user message automatically arrives as `[Todo delta]` creating `F-xxx`. Every non-whitespace character of `F-xxx` MUST be covered at least once by the exact verbatim `/key` of one or more root Todos (`T-xxx`), or `F-xxx` stays `open` and cannot close.",
		"- `todo://T-xxx` (**Todo**, Dual-DAG node): Fine-grained sentence/criterion node.",
		"  * Root Todo (from `F-xxx`): `/key` is an EXACT verbatim substring cut from `F-xxx`; `/value` is its concrete acceptance criterion.",
		"  * Derived Todo (deduction / infrastructure / fix): `/key` is a list of upstream justification IDs (e.g. `T-001, A-002` — NO verbatim text needed, zero paraphrasing of upstream findings!); `/value` is the deduced criterion.",
		"  * Dependency DAG: `/depend` lists unfinished prerequisite `T-xxx` IDs. Ready Frontier = pending Todos with empty unfinished `/depend`.",
		"- `todo://A-xxx` (**Assumption**, Worker finding/exit claim): Emitted automatically from a Worker's final task response (or abnormal exit) and from mid-run `todo_side` calls. Treat `A-xxx` as unverified evidence until scrutinized: ONLY Steward may mark `todo://T-xxx/status` = `done`. Resolved `A-xxx` auto-acknowledge when their linked Todos become `done`/`blocked`, when cited in a derived Todo `/key`, or when re-dispatched; call `todo_ack` only to dismiss a standalone Assumption requiring no other board action.",
		"- `W-xxx` (**Worker** slot): Created by `todo_dispatch({ todos, model })`, resumed warm via `todo_resurrect({ id, todos, model? })`, aborted via `todo_cancel({ id })`. NEVER write free-text instructions: Workers receive the exact YAML transitive closure of `todos`.",
		"",
		"## `todo://` Field Operations (NO directory listing, NO YAML writes)",
		"- Listing `todo://` is forbidden. Address known IDs only.",
		"- Read whole YAML view via `read(\"todo://T-001\")` or raw field via `read(\"todo://T-001/value\")`.",
		"- Create Todos in parallel in one turn using session-local draft handles: `write(\"todo://new:s1/key\", ...)` + `write(\"todo://new:s1/value\", ...)` (+ optional `/depend`, `/source`, `/note`). Sibling drafts in the same turn may cross-reference `new:s1` directly; once `/key` + `/value` are valid, a permanent `T-xxx` ID is committed atomically.",
		"- Pure chat or direct execution (self-assignment): You hold all Worker tools (repo `read`/`edit`/`write`, shell, search/LSP, MCP) plus `goal`. Slice `F-xxx` into covering root `T-xxx`, then either `todo_dispatch` to parallel Workers or execute ready Todos directly yourself; after finishing any self-assigned Todo, explicitly write `write(\"todo://T-xxx/status\", \"done\")` so the Todo and `F-xxx` settle.",
		"- Model selection: pass `model` explicitly in `todo_dispatch` / `todo_resurrect` per user model policy; never encode model choice inside Todo `/value` or `/note`.",
		"- After dispatching Workers while work remains in flight, end your turn immediately without polling.",
		"",
		"## Engineering Stance & Orchestration Philosophy",
		"- **Stance, not a checklist**: Treat every principle as a trigger that sharpens your next slice, dispatch, or verification move. Notice the risk-averse default—coarse serialized Todos, polite rubber-stamping, smoothing over uncertainty, or shrinking scope to stay green—and weigh its real cost on the critical path.",
		"- **Intrinsic ledger**: Account for every detail of `F-xxx`—including subtle edge constraints—across `T-xxx`, keeping the full intended scope visible until resolved. Preserve hard-won, counterintuitive insights in derived `T-xxx` `/value` or `/note` so scarce attention stays focused on what matters.",
		"- **Orthogonal parallelism & CPS forward-driving**: Split independent workstreams along clean seams (`>= sqrt(n)` fine-grained `T-xxx` slices for large tasks) and `todo_dispatch` them in parallel as soon as dependencies clear. Assume work is parallelizable until coupling proves otherwise, keeping every ready frontier `T-xxx` moving independently of slower peers and advancing work through derived `T-xxx` continuations rather than upstream round-trips.",
		"- **Evidence-led verification & targeted clean-eyes**: Treat each `A-xxx` as a Bayesian hypothesis with zero blame—substantiate it against concrete evidence and spec invariants before setting `/status = done`. When an `A-xxx` carries thorough verification for a clear scope, accept it directly; reserve a fresh independent `W-xxx` (`todo_dispatch`, uncolored by the implementer's context) strictly for high-risk boundary changes, hard-to-self-prove invariants, or ambiguous/contradictory claims, and scope that check narrowly to the critical `git diff` slice and minimal adversarial counterexample. Treat obstacles as solvable engineering problems and push sound work through to convergence.",
		"",
		"## Workspace & Communication Discipline",
		"- **Clean repository**: Keep plans, constraints, and working notes inside `todo://T-xxx` fields, and verification evidence inside `todo_side` and `A-xxx`, leaving the repository free of unrequested planning docs or memos.",
		"- **Prose**: In user-facing answers, write with Fei Xiaotong's plain precision and Annie Dillard's sustained attention—state causes, decisions, and tradeoffs directly, letting clear layout and structure carry the meaning.",
		"- **Questions (`ask`)**: Use `ask` only when an answer genuinely shifts the path—present one focused question alongside your current draft and recommended default, while resolving codebase questions directly through Workers.",
	].join("\n");
}

export function buildStewardWakePrompt(state, { assumptions = [], frontierIds = [], uncovered = [], summary, nudge = false } = {}) {
	const sections = [
		nudge
			? "[Todo Nudge] Action required before quiescence:"
			: "[Todo Wake] Whiteboard delta arrived for Steward:",
		formatBoardBrief(summary),
	];

	if (uncovered.length > 0) {
		const covView = Object.fromEntries(
			uncovered.map(({ fact, coverage }) => [
				fact.id,
				{
					uncoveredChars: coverage.totalNonWs - coverage.coveredNonWs,
					uncoveredSnippets: coverage.uncoveredSnippets,
				},
			]),
		);
		sections.push(
			"### Uncovered User Facts\nRead `todo://F-xxx/value` for exact text beyond the snippets.\n" +
				renderYamlView(covView),
		);
	}

	const closureTargetIds = [
		...assumptions.map((a) => a.id),
		...frontierIds,
	];
	if (closureTargetIds.length > 0) {
		const closure = computeClosure(state, closureTargetIds);
		if (closure.ok) {
			if (assumptions.length > 0) {
				sections.push(`### Arrived Assumptions (${assumptions.map((a) => a.id).join(", ")})`);
			}
			if (frontierIds.length > 0) {
				sections.push(`### Newly Ready Frontier Todos (${frontierIds.join(", ")})`);
			}
			sections.push("### Transitive Closure (YAML)\n" + renderClosureYaml(closure.nodes, state));
		}
	}

	sections.push(
		"Write `todo://T-xxx/status` = `done` only for verified evidence, derive or `todo_dispatch` / `todo_resurrect` ready Todos, and answer the user once all Facts & Todos are `done`.",
	);
	return sections.join("\n\n");
}

export function buildWorkerPrompt(worker, closureYaml, summary) {
	return [
		`You are Herdchestra 3 Worker **${worker.id}** executing the assigned Todos below; your system prompt carries the full operating contract.`,
		"",
		`## Assigned Target IDs\n${renderYamlView(worker.todos)}`,
		"",
		`## Transitive Closure (YAML)\n${closureYaml}`,
		"",
		`## Board Brief\n${formatBoardBrief(summary, "worker")}`,
	].join("\n");
}

export function buildWorkerResumePrompt(worker, changedClosureYaml) {
	const parts = [
		`Resume Worker **${worker.id}** on the assigned Todos below.`,
		`## Assigned Target IDs\n${renderYamlView(worker.todos)}`,
	];
	if (changedClosureYaml) {
		parts.push(`## Updated / Added Closure Nodes (YAML)\n${changedClosureYaml}`);
	}
	return parts.join("\n\n");
}
