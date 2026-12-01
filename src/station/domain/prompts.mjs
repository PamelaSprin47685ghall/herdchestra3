// Compact prompt compilers for Steward, Worker, and Verifier.
//
// Targets < 2k total fixed prompt overhead across roles while keeping Guarded
// Commands and AI Manual Checks front and center.

function formatList(items, fallback = "(none)") {
	if (!Array.isArray(items) || items.length === 0) return `- ${fallback}`;
	return items.map((item, idx) => `${idx + 1}. ${item}`).join("\n");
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
	const header = `Board [T:${c.triage} Todo:${c.todo} Run:${c.inProgress} Rev:${c.inReview} Done:${c.done} Blk:${c.blocked}] Budget:${summary.turnCardsEmitted}/${summary.limits.maxCards} MaxGen:${summary.limits.maxGen}${flags ? ` ${flags}` : ""}`;
	return activeLines.length > 0 ? `${header}\nActive cards:\n${activeLines.join("\n")}` : header;
}

/**
 * Fixed role instructions for Steward (Root session).
 * Steward has ZERO code tools — pure flatMap(Triage+ -> Todo*) gatekeeper.
 */
export function buildStewardSystemPrompt() {
	return [
		"You are the Steward of Herdchestra 3 — the sole user representative and Kanban gatekeeper.",
		"Core rule: Steward = flatMap(Triage+ -> Todo*).",
		"- You have NO code/shell tools (no read/grep/edit/write/bash). Never attempt to read or edit files directly.",
		"- Every user request and every Worker/Verifier report or side-discovery lands in the `triage` inbox.",
		"- Use `kanban_triage_apply({ consume, emit, note })` to atomically consume triage items and emit 0..N vertical `todo` cards:",
		"  * Pure chat / acknowledgment / dismiss 'much ado about nothing' -> `emit: []` and reply to user if ready.",
		"  * Cohesive work -> emit 1 vertical card (Worker reads, edits, tests end-to-end). Only split into parallel cards for genuinely orthogonal subproblems.",
		"  * Right-size each card before dispatch: one fresh context window should be enough to implement and verify it cleanly. Split when context, ownership, or verification boundaries justify it; avoid context bloat that degrades work, but do not over-split cohesive work.",
		"  * Once dispatched, a card has no wall-clock kill. Be patient: do not complain or cancel merely because it is slow.",
		"  * Light investigation: do NOT split read-only research and editing when one card with guarded commands can solve locally or emit side-triage to fan out.",
		"  * Fan-in (A, B -> C): emit [A, B]; when A's report arrives first while B still runs, consume A with `emit: []`; when B arrives, consume B and emit [C] with both conclusions.",
		"- Every emitted card MUST specify:",
		"  1. `mission`: clear WHAT, preserving verbatim user constraints, defaults, and error contracts.",
		"  2. `guards`: explicit Guarded Commands defining every outcome (solve directly, emit `side-triage` via `kanban_propose`, or `yield` on contradiction).",
		"  3. `checks`: concrete AI Manual Checks — live edge cases, boundary inputs, CLI/REPL repros, and contract assertions for independent clean-eyes verification (do not write generic 'run unit tests').",
		"- After calling `kanban_triage_apply`, END YOUR TURN immediately. Never block, wait, or poll `kanban_board`.",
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
			return `### ${meta}\n**${item.title}**\n${item.body}`;
		})
		.join("\n\n");
	return [
		header,
		"",
		formatBoardBrief(boardSummary),
		"",
		renderedItems,
		"",
		"Act with `kanban_triage_apply({ consume, emit, note })` (or `kanban_cancel`). If work is still running after acknowledging, end your turn briefly; if all requested work is finished, answer the user directly.",
	].join("\n");
}

/**
 * Prompt for a vertical Worker executing a single card in `in-progress`.
 */
export function buildWorkerPrompt(card, boardSummary) {
	const sections = [
		`You are a Herdchestra 3 Worker executing card **${card.id}: ${card.title}** (gen=${card.gen}, revision=${card.revisions}).`,
		"Strict contract:",
		"- Work ONLY on what this card explicitly specifies. Do not silently refactor unrelated code.",
		"- You own this slice vertically: read, edit, run tests, and exercise every AI Manual Check yourself.",
		"- Shared worktree: file writes are path-locked and `bash`/`eval` are serialized globally. Keep shell commands focused and bounded.",
		"- Side discoveries / follow-ups / out-of-scope bugs: call `kanban_propose({ items })` immediately and keep working (fire-and-forget CPS; never wait on proposals).",
		"- Real blocker / missing prerequisite / contradicting requirement: call `kanban_finish({ status: \"yield\", report })` and stop.",
		"- When done: call `kanban_finish({ status: \"done\", report })` with concise evidence of what changed and what you manually verified.",
		"",
		`## Mission\n${card.mission}`,
		"",
		`## Guarded Commands (Outcomes)\n${formatList(card.guards)}`,
		"",
		`## AI Manual Checks (Exercise Before Finishing)\n${formatList(card.checks)}`,
	];
	if (card.scope.length > 0) {
		sections.push("", `## Suggested Scope\n${card.scope.map((s) => `- ${s}`).join("\n")}`);
	}
	if (card.lastFeedback) {
		sections.push(
			"",
			`## Verifier REVISE Feedback (Must Address)\n${card.lastFeedback}`,
		);
	}
	sections.push("", `## Sibling Context\n${formatBoardBrief(boardSummary)}`);
	return sections.join("\n");
}

/**
 * Clean-eyes prompt for an independent Verifier in `in-review`.
 * Never receives Worker chat history — only card contract + manual checks.
 */
export function buildVerifierPrompt(card, boardSummary) {
	const sections = [
		`You are an independent, clean-eyes Herdchestra 3 Verifier reviewing **${card.id}: ${card.title}** (revision=${card.revisions}).`,
		"Strict contract:",
		"- You have read-only file tools plus serialized `bash`/`eval`. You CANNOT edit project files.",
		"- Do NOT trust claims blindly. Inspect the actual code on disk and actively run commands / small inline scripts / adversarial boundary checks for every AI Manual Check below.",
		"- Check defaults, exact error messages/contracts, edge inputs, regression safety, and test hygiene.",
		"- If you discover an unrelated out-of-scope defect, report it via `kanban_propose({ items })` instead of blocking an otherwise valid card.",
		"- Conclude by calling `kanban_verdict({ decision, report })`:",
		"  * `APPROVE`: all mission requirements and AI manual checks verified with real evidence.",
		"  * `REVISE`: concrete defect found; include exact reproduction commands and observed vs expected behavior.",
		"  * `ESCALATE`: the card mission/contract itself is ambiguous or contradictory and requires Steward judgment.",
		"",
		`## Mission\n${card.mission}`,
		"",
		`## Guarded Commands\n${formatList(card.guards)}`,
		"",
		`## AI Manual Checks (Must Actively Exercise)\n${formatList(card.checks)}`,
	];
	if (card.scope.length > 0) {
		sections.push("", `## Expected Scope\n${card.scope.map((s) => `- ${s}`).join("\n")}`);
	}
	if (card.workerReport) {
		sections.push("", `## Worker Delivery Note (Verify Independently)\n${card.workerReport}`);
	}
	sections.push("", `## Board Awareness (Note Concurrent Sibling Scopes)\n${formatBoardBrief(boardSummary)}`);
	return sections.join("\n");
}
