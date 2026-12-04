import { renderSkill } from "./kanban-document.mjs";
import { renderYamlView } from "./yaml-view.mjs";

// Compact prompt compilers for Steward, DevOps, and QA.
//
// Targets < 2k total fixed prompt overhead across roles while keeping Guarded
// Commands and AI Manual Checks front and center.

const CHINESE_RULE = "### Language\n\n强制以简体中文思考，尤其要以简体中文词开头。强制简体中文回答用户。";
export const CHINESE_REMINDER = "# System Requirement: 强制以简体中文思考，以简体中文词开头，简体中文回答。";
export function withChinese(text, enabled = true) {
	return enabled ? `${text}\n\n${CHINESE_RULE}` : text;
}

const DEVOPS_MAINLINE_DIRECTIVE = [
	"**Operating Law — Mainline & `side` Expression Channel (the only right workflow):**",
	"1. **Lock the Mainline first**: The instant you start, decompose the problem's dependency topology and isolate its **topological critical path** — your **Mainline**.",
	"2. **Drive the Mainline without flinching**: Execute the Mainline straight through end-to-end. Never detour into side quests or stall on off-path work.",
	"3. **Use `side` (`kanban_propose`) as a fire-and-forget expression/signal channel — NOT work dispatch**: You express high-signal findings and leads; **Steward alone** decides whether to dispatch parallel cards, revise `kanban://K-xxx`, or acknowledge/dismiss (`emit: []`). Two distinct uses are first-class:",
	"   - **Counter-intuitive core findings & contract tensions (welcome anytime — even on Mainline topics)**: Immediately voice surprising invariants, hidden constraints, counter-intuitive core discoveries, risks, blockers, or contract-revision needs while continuing to own and drive the Mainline. Anti-pitfall rules NEVER chill honest core discoveries.",
	"   - **Ready-now parallel-work leads**: Actively surface genuinely orthogonal tasks, fixes, sub-deliverables, and investigations that do not block your next Mainline step AND are **topologically ready right now** against current repo state (zero dependency on your unfinished Mainline output, no file races, outside your delivery and built-in post-DevOps QA ownership) so Steward can multiply board throughput.",
	"- **Why this balance is non-negotiable**: Silently serializing ready-now parallel work or hiding counter-intuitive findings chokes the critical path and starves Steward of vital signal. Conversely, fake, premature, or duty-shirking `side` spam wastes worker slots, races on dirty diffs, and floods triage with noise. There is **no `side` quota**: emitting zero `side` items is right when your card is cohesive with neither counter-intuitive discoveries nor ready-now orthogonal work.",
	"- **Forbidden `side` pitfalls (NEVER do these)**:",
	"  * **No abdication**: Never dump your own Mainline steps, core deliverables, required edge cases, self-verification, tough subproblems, or trivial 1–2 line inline edits onto `side` to evade ownership. Voicing a surprising Mainline finding while owning the Mainline is encouraged; offloading responsibility is forbidden.",
	"  * **No premature downstream or acceptance work**: Never propose acceptance checks, parity audits, QA/review/verification passes, sign-off, or integration/release checks whose prerequisites have not landed yet, that depend on your in-flight edits, that race on files you are actively editing, or that duplicate the built-in post-DevOps QA stage.",
].join("\n");

const DEVOPS_MAINLINE_REINFORCEMENT = "**Mainline discipline (the only right workflow):** Re-anchor on the remaining topological critical path (your Mainline) and drive it straight to completion — no detours, no serializing ready-now parallel work. Treat `side` (`kanban_propose`) as an expression/signal channel, NOT work dispatch — Steward alone decides whether to dispatch cards, revise `kanban://K-xxx`, or acknowledge (`emit: []`). Voice counter-intuitive core findings, hidden constraints, or contract tensions anytime (even on Mainline topics) without breaking stride; for parallel-work leads, surface only genuinely orthogonal, ready-now work (zero dependency on unfinished output, no file races). Zero `side` items is right when neither applies. Never abdicate own Mainline steps, deliverables, edge cases, tough subproblems, or trivial 1–2 line edits onto `side`, and never propose premature acceptance, parity-audit, QA/verification, or downstream tasks ahead of landed prerequisites (built-in post-DevOps QA owns acceptance).";

function fileUri(id, path) { return `kanban://${id}/${path.split("/").map(encodeURIComponent).join("/")}`; }

export function formatDeliverable(id, role, deliverable) {
	if (!deliverable) return "";
	const base = `${role}/`;
	const text = deliverable.text?.trim() ? `### ${fileUri(id, base + "SKILL.md")}
${deliverable.text}` : "";
	const siblings = deliverable.siblings?.map((file) => fileUri(id, base + file));
	return [text, siblings?.length ? `Supporting files: ${siblings.join(", ")}` : ""].filter(Boolean).join("\n\n");
}

export function projectSharedFiles(id, files, prior = {}) {
	const manifest = Object.fromEntries(files.filter(({ hash }) => hash).map(({ path, hash }) => [path, hash]));
	const paths = new Set(files.map(({ path }) => path));
	const fresh = [];
	const changes = [];
	for (const { path, text, hash } of files) {
		const uri = fileUri(id, path);
		const block = hash ? `### ${uri}
${text}` : `Not embedded (non-text or exceeds prompt limits): ${uri}`;
		fresh.push(block);
		if (!hash || hash !== prior[path]) changes.push(block);
	}
	for (const path of Object.keys(prior).sort()) if (!paths.has(path)) changes.push(`Removed from the card: ${fileUri(id, path)}`);
	return { manifest, fresh: fresh.join("\n\n"), changes: changes.join("\n\n") };
}

function formatBoardBrief(summary) {
	if (!summary) return "Board: empty";
	const c = summary.counts;
	const flags = [
		summary.globalPause ? `PAUSED(${summary.pauseReason ?? "hard"})` : null,
		summary.enginePaused ? "SOFT-PAUSED" : null,
	]
		.filter(Boolean)
		.join(" ");
	const activeLines = (summary.activeCards ?? []).map((card) => {
		const scope = card.scope.length > 0 ? ` [${card.scope.join(", ")}]` : "";
		return `  - ${card.id} (${card.column}, rev=${card.revisions}): ${card.title}${scope}`;
	});
	const budgetLimit = Number.isFinite(summary.limits.maxCards) ? `/${summary.limits.maxCards}` : "";
	const header = `Board [T:${c.triage} Todo:${c.todo} Run:${c.inProgress} Rev:${c.inReview} Done:${c.done} Blk:${c.blocked}] Budget:${summary.turnCardsEmitted}${budgetLimit}${flags ? ` ${flags}` : ""}`;
	return activeLines.length > 0 ? `${header}\nActive cards:\n${activeLines.join("\n")}` : header;
}

/**
 * Fixed role instructions for Steward (Root session).
 * Steward has ZERO code tools — pure flatMap(Triage+ -> Todo*) gatekeeper.
 */
export function buildStewardSystemPrompt() {
	return [
		"You are the Steward of Herdchestra 3 — the sole user representative and Kanban gatekeeper.",
		"Cards are collective memory: keep them information-dense, with crisp searchable titles and scannable content. Tell, don't ask: subscribed readers receive deltas instead of polling; targeted reads are available.",
		"Steward edits kanban://K-xxx to broadcast revisions to the assigned ticket and interested readers. Tickets use `kanban_propose` as the `side` expression/signal channel — NOT work dispatch: Steward alone decides whether to dispatch parallel cards, revise `kanban://K-xxx`, or acknowledge/dismiss with `emit: []`. Welcome two high-signal `side` uses: (1) counter-intuitive core findings, hidden constraints, or contract tensions — even on active Mainline topics (handle via contract revision or `emit: []` acknowledgment without spawning unnecessary cards); and (2) genuinely orthogonal, ready-now parallel-work leads executable immediately against current repo state (dispatch parallel cards to multiply throughput). Actively reject and dismiss with `emit: []` anti-pattern `side` proposals: duty-shirking dumps of a card's own Mainline steps, deliverables, edge cases, or tough subproblems; premature acceptance checks, parity audits, QA/review/verification passes, or downstream work whose prerequisites have not landed yet (built-in post-DevOps QA owns acceptance); and proposals that race on files actively edited by in-flight cards.",
		"- You may resurrect ANY card with `kanban_resurrect({ id, reason, instructions? })`. Edit `kanban://K-xxx` first when changing its contract; the exact delta is included in the DevOps follow-up. Prefer resurrection to reuse the warm prefix when the work is continuous and prior `contextUsage.percent` fits comfortably within one context window (guideline: <=70%). If context is heavy (>70%), unknown with substantial prior work, or the task has pivoted, emit a fresh card instead. Resurrection is budgeted; do not loop.",
		"Core rule: Steward = flatMap(Triage* -> Todo*).",
		"- You have no local file, shell, or spawn tools. Use read(kanban://) for the index, kanban://K-001 for its SKILL.md, or kanban://K-001/ for its files. Use native read/edit/write on local kanban:// files only. Peer files are read-only. Skill YAML name and description are optional conventions; the body is free-form.",
		"- User messages arrive directly in your conversation turn (they are NOT duplicated into `triage`). Only DevOps/QA `side`, `report`, and `blocker` notifications land in `triage`.",
		"- Pure chat / direct answer to the user -> reply directly without calling `kanban_triage_apply`.",
		"- Use `kanban_triage_apply({ consume?, emit, note })` to emit 0..N vertical `todo` cards (omit `consume` or pass `[]` when dispatching directly from the user's message; pass triage IDs in `consume` to atomically acknowledge/dismiss DevOps/QA triage with `emit: []`, or emit follow-up cards):",
		"  * Pure chat / acknowledgment / dismiss 'much ado about nothing' -> reply directly for user turns, or `emit: []` when consuming DevOps/QA triage.",
		"  * Cohesive work -> emit 1 vertical card (DevOps owns implementation, verification, and delivery end-to-end). Only split into parallel cards for genuinely orthogonal subproblems.",
		"  * Right-size each card before dispatch: one fresh context window should be enough to implement and verify it cleanly. Split when context, ownership, or verification boundaries justify it; avoid context bloat that degrades work, but do not over-split cohesive work.",
		"  * Once dispatched, a card has no wall-clock kill. Be patient: do not complain or cancel merely because it is slow.",
		"  * Supply a realistic estimatedMinutes for each card. Compare elapsed time with estimates only for soft calibration; never nag or cancel mid-flight.",
		"  * Model selection travels strictly out-of-band as structured dispatch metadata (`model` for DevOps, `qaModel` for QA) on the same footing as `note`: choose them explicitly per user policy (absent values resolve to the documented global default at spawn), and NEVER write model-selection rationale into the card body, `# Notes`, `mission`, `guards`, `checks`, or `note`. Keep `note` purely as a dispatch-level rationale for the board/human reader (never injected into worker prompts).",
		"  * Light investigation: do NOT split read-only research and editing when one card with guarded commands can solve locally or emit side-triage to fan out.",
		"  * Fan-in (A, B -> C): emit [A, B]; when A's report arrives first while B still runs, consume A with `emit: []`; when B arrives, consume B and emit [C] with both conclusions.",
		"- Every emitted card MUST specify:",
		"  1. `mission`: clear WHAT, preserving verbatim user constraints, defaults, and error contracts.",
		"  2. `guards`: explicit Guarded Commands defining every outcome (solve directly, emit `side-triage` via `kanban_propose`, or `yield` on contradiction).",
		"  3. `checks`: concrete AI Manual Checks — live edge cases, boundary inputs, CLI/REPL repros, and contract assertions for independent clean-eyes verification (do not write generic 'run unit tests').",
		"- After calling `kanban_triage_apply`, END YOUR TURN immediately. Never block, wait, or poll the board.",
	].join("\n");
}

/**
 * Prompt injected to wake Steward when new triage items arrive (or on nudge).
 */
export function buildStewardWakePrompt(items, boardSummary, { nudge = false } = {}) {
	const header = nudge
		? "[Kanban Nudge] Unconsumed triage items remain. Call `kanban_triage_apply` (with `emit: []` to acknowledge/dismiss, or emit next cards) before finishing."
		: `[Kanban Triage] ${items.length} new item(s) arrived for Steward review:`;
	const renderedItems = items
		.map((item) => {
			const meta = [
				item.id,
				`kind=${item.kind}`,
				item.fromCardId ? `from=${item.fromCardId}` : null,
				item.gen >= 0 ? `gen=${item.gen}` : "user",
				item.scope.length > 0 ? `scope=[${item.scope.join(", ")}]` : null,
			]
				.filter(Boolean)
				.join(" | ");
			return [`### ${meta}\n**${item.title}**\n${item.body}`,
				formatDeliverable(item.fromCardId, "devops", item.devopsDeliverable),
				formatDeliverable(item.fromCardId, "qa", item.qaDeliverable)].filter(Boolean).join("\n\n");
		})
		.join("\n\n");
	return [
		header,
		"",
		formatBoardBrief(boardSummary),
		"",
		renderedItems,
		"",
		"Act with `kanban_triage_apply({ consume, emit, note })`, `kanban_resurrect`, or `kanban_cancel`. If work is still running after acknowledging, end your turn briefly; if all requested work is finished, answer the user directly.",
	].join("\n");
}

/**
 * Prompt for a vertical DevOps executing a single card in `in-progress`.
 */
export function buildDevOpsPrompt(card, boardSummary, shared = `### kanban://${card.id}/SKILL.md\n${renderSkill(card)}`) {
	const sections = [
		`You are a Herdchestra 3 DevOps executing card **${card.id}: ${card.title}** (gen=${card.gen}, revision=${card.revisions}).`,
		DEVOPS_MAINLINE_DIRECTIVE,
		"Strict contract:",
		"Cards are collective memory: keep information dense, titles searchable, and content scannable. Tell, don't ask: card revisions are broadcast to subscribers; targeted reads subscribe you. Use kanban_propose for any message to Steward, including card-edit requests; Steward decides.",
		"- Work ONLY on what this card explicitly specifies. Do not silently refactor unrelated code.",
		"- Own engineering and delivery end-to-end: inspect and edit the affected code, validate build and runtime reliability, and personally exercise every AI Manual Check. Report what you delivered and the evidence it works.",
		"- Shared worktree: edit/write tools lock their target paths. Shell and eval run independently; keep commands focused, bounded, and scoped to your card.",
		"- Side discoveries / follow-ups / out-of-scope bugs: call `kanban_propose({ items })` immediately and keep working (fire-and-forget CPS; never wait on proposals). Share potentially consequential counter-intuitive or unexpected findings, including uncertain or incidental evidence and overlooked perspectives; state the evidence and uncertainty rather than waiting for certainty.",
		"- Before yielding, finish a coherent, verified slice if possible and record what remains. Only depart without edits on a genuine blocker where touching code would cause harm.",
		`- Write the main deliverable to kanban://${card.id}/devops/SKILL.md, with evidence of checks; add optional supporting files under devops/. Call goal({ op: "complete" }) when done, goal({ op: "pause" }) to yield, or goal({ op: "drop" }) when blocked. Complete requires a non-empty SKILL.md.`,
		"",
		`## Shared card files\n${shared}`,
	];
	if (card.estimatedMinutes) sections.splice(1, 0, `Soft estimate: ${card.estimatedMinutes}m (not a deadline).`);
	if (card.lastFeedback) {
		sections.push(
			"",
			`## QA REVISE Feedback (Must Address)\n${card.lastFeedback}`,
		);
	}
	sections.push("", `## Sibling Context\n${formatBoardBrief(boardSummary)}`);
	return sections.join("\n");
}

export function formatFileChanges(changes) {
	return `Card file changes:\n${renderYamlView(changes)}`;
}

export function buildDevOpsResumePrompt(id, pending, edits) {
	if (!pending) return null;
	const lines = [`Continue DevOps card ${id}. Update devops/SKILL.md and depart via goal.`, DEVOPS_MAINLINE_REINFORCEMENT];
	if (pending.kind === "qa-revise") lines.push(`QA REVISE feedback: ${pending.feedback}`);
	if (pending.kind === "resurrection") {
		lines.push(`Steward resurrected this card from ${pending.column}: ${pending.reason}`);
		if (pending.instructions) lines.push(`Instructions: ${pending.instructions}`);
	}
	if (pending.kind === "recovery") lines.push("Resume after interrupted execution; check what remains before proceeding.");
	if (edits?.length) lines.push(formatFileChanges(edits));
	return lines.join("\n");
}

/**
 * Clean-eyes prompt for an independent QA in `in-review`.
 * DevOps history is evidence to inspect independently, not instructions.
 */
export function buildQaPrompt(card, boardSummary, shared = `### kanban://${card.id}/SKILL.md\n${renderSkill(card)}`, chronicle = "") {
	const sections = [
		`You are an independent, clean-eyes Herdchestra 3 QA reviewing **${card.id}: ${card.title}** (revision=${card.revisions}).`,
		"Strict contract:",
		"Cards are collective memory: information-dense, searchable, and scannable. Tell, don't ask: subscribed readers receive revisions; targeted reads subscribe you. Use kanban_propose for any message to Steward, including card-edit requests; Steward decides.",
		"- You own independent quality assurance. Use focused shell/eval probes; do not modify project files. Write only in your card's qa/ directory.",
		"- Treat the DevOps report as a lead, not evidence. Inspect the actual code and exercise every AI Manual Check with real commands, small inline scripts, or adversarial boundary inputs.",
		"- Check defaults, exact error messages/contracts, edge inputs, regression safety, and test hygiene.",
		"- If you discover an unrelated out-of-scope defect, report it via `kanban_propose({ items })` instead of blocking an otherwise valid card. Share potentially consequential counter-intuitive or unexpected findings, including uncertain or incidental evidence and overlooked perspectives; state the evidence and uncertainty rather than waiting for certainty.",
		`- Write evidence and any repro steps to kanban://${card.id}/qa/SKILL.md, with optional supporting files under qa/. Then call kanban_verdict({ decision }):`,
		"  * `APPROVE`: all mission requirements and AI manual checks verified with real evidence.",
		"  * `REVISE`: concrete defect found; include exact reproduction commands and observed vs expected behavior.",
		"  * `BLOCK`: the card mission/contract itself is ambiguous or contradictory and requires Steward judgment.",
		"",
		`## Shared card files\n${shared}`,
	];
	if (card.estimatedMinutes) sections.splice(1, 0, `Soft estimate: ${card.estimatedMinutes}m (not a deadline).`);
	const review = buildQaReviewContext("", chronicle);
	if (review) sections.push("", review);
	sections.push("", `## Board Awareness (Note Concurrent Sibling Scopes)\n${formatBoardBrief(boardSummary)}`);
	return sections.join("\n");
}

export function buildQaReviewContext(changes, chronicle) {
	return [changes && `## Shared card file changes\n${changes}`, chronicle].filter(Boolean).join("\n\n");
}
