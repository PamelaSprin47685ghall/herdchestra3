import { formatTextChange } from "./text-diff.mjs";
import { failure, ok } from "./primitives.mjs";
import { parseKanbanUri, parseKanbanWrite, renderKanbanDocument } from "./kanban-document.mjs";
import { buildDevOpsPrompt, buildDevOpsResumePrompt, buildQaPrompt } from "./prompts.mjs";
import { isBoardActive, shouldHoldRun } from "./steward-wake.mjs";

export function planEffects(state, previous, { interactive, runningCount, persist, publish, snapshot, stageSpecs, wake, aborts }) {
	return {
		revision: state.revision,
		deltas: planDelta(previous, state),
		hold: shouldHoldRun(state, { interactive, runningCount }),
		persist, publish, snapshot, stageSpecs, wake, aborts,
	};
}

export function projectSummary(state, runningCount, usageField) {
	const counts = { triage: state.triage.length, todo: 0, inProgress: 0, inReview: 0, done: 0, yielded: 0, blocked: 0, cancelled: 0 };
	const keys = { todo: "todo", "in-progress": "inProgress", "in-review": "inReview", done: "done", yielded: "yielded", blocked: "blocked", cancelled: "cancelled" };
	const activeCards = [];
	for (const card of state.cards) {
		const key = keys[card.column];
		if (!key) continue;
		counts[key] += 1;
		if (key === "todo" || key === "inProgress" || key === "inReview") activeCards.push({
			...(card.contextUsage ? { contextUsage: { ...card.contextUsage } } : {}),
			id: card.id, column: card.column, title: card.title, scope: [...card.scope], revisions: card.revisions, gen: card.gen,
		});
	}
	return { revision: state.revision, counts, activeCards, turnCardsEmitted: state.turnCardsEmitted,
		resurrectionsThisTurn: state.resurrectionsThisTurn, limits: { ...state.limits }, enginePaused: state.enginePaused,
		globalPause: state.globalPause, pauseReason: state.pauseReason, stewardState: state.steward.state,
		awaitingUser: state.steward.awaitingUser, runningCount, ...usageField, active: isBoardActive(state) };
}

export function planKanbanWrite(state, uri, content, options, ownerId, now) {
	const parsed = parseKanbanUri(uri);
	if (!parsed.ok) return parsed;
	if (!parsed.entity.startsWith("K-") || parsed.section) return failure("READ_ONLY", "Only whole card documents can be written.");
	if (options.role !== "steward") return failure("ROLE_FORBIDDEN", "Use kanban_propose to request a card revision.");
	if (options.baseRevision !== undefined && options.baseRevision !== state.revision) return failure("REVISION_CONFLICT", "Board revision changed.");
	const card = state.cards.find((c) => c.id === parsed.entity);
	if (!card) return failure("NOT_FOUND", "Card not found.");
	if (card.ownerId && card.ownerId !== ownerId) return failure("READ_ONLY", "Foreign card is read-only.");
	const current = renderKanbanDocument(state, uri);
	const before = parseKanbanWrite(current.content), after = parseKanbanWrite(content);
	if (!after.ok) return after;
	for (const key of ["id", "metadata", "devopsReport", "lastFeedback", "report"]) if (before[key] !== after[key]) return failure("READ_ONLY", "Lifecycle fields are read-only.");
	const next = { ...card, estimatedMinutes: after.estimatedMinutes, title: after.title, mission: after.mission, guards: after.guards, checks: after.checks, scope: after.scope, note: after.note || null, updatedAt: now };
	let journal;
	let requeueYielded = false;
	for (const key of ["title", "mission", "guards", "checks", "scope", "note", "estimatedMinutes"]) {
		if (JSON.stringify(next[key]) === JSON.stringify(card[key])) continue;
		if (card.column === "yielded" && ["mission", "guards", "checks", "scope"].includes(key)) requeueYielded = true;
		const field = key === "note" ? "notes" : key;
		journal ??= { ...card.pendingDevopsEdits };
		const original = journal[field] ? journal[field].before : card[key];
		if (JSON.stringify(original) === JSON.stringify(next[key])) delete journal[field];
		else journal[field] = { before: original, after: next[key] };
	}
	if (journal) {
		if (Object.keys(journal).length) next.pendingDevopsEdits = journal;
		else delete next.pendingDevopsEdits;
	}
	return ok({
		id: card.id,
		epoch: card.epoch,
		contractChanged: Boolean(journal),
		requeueYielded,
		nextState: { ...state, revision: state.revision + 1, cards: state.cards.map((c) => c.id === card.id ? next : c) },
	});
}

export function planStageSpec(launch, summary, signal) {
	const isQa = launch.stage === "qa";
	const resume = isQa ? null : launch.pendingResume;
	const resumePrompt = buildDevOpsResumePrompt(launch.card.id, resume, launch.pendingDevopsEdits);
	const prompt = isQa ? buildQaPrompt(launch.card, summary) : [
		buildDevOpsPrompt(launch.card, summary),
		resume?.kind !== "qa-revise" && buildDevOpsResumePrompt(launch.card.id, resume, null),
	].filter(Boolean).join("\n\n");
	return { id: `${launch.card.id}:${launch.stage}#${launch.epoch}`, cardId: launch.card.id, stage: launch.stage,
		role: isQa ? "qa" : "devops", epoch: launch.epoch, label: `[${launch.card.id}] ${isQa ? "QA" : "DevOps"}: ${launch.card.title}`,
		prompt, resumePrompt, sessionRef: isQa ? null : launch.card.devopsSessionRef ?? null,
		allowResume: Boolean(resumePrompt && launch.card.devopsSessionRef), readOnly: isQa,
		model: isQa ? (launch.card.qaModel ?? launch.card.model) : launch.card.model, signal };
}

export function planDelta(previous, state) {
	if (previous === state) return [];
	const before = new Map([...previous.cards, ...previous.triage].map((item) => [item.id, item]));
	const after = new Map([...state.cards, ...state.triage].map((item) => [item.id, item]));
	const events = [];
	for (const id of new Set([...before.keys(), ...after.keys()])) {
		const a = before.get(id), b = after.get(id);
		if (a === b) continue;
		const changes = {};
		for (const key of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
			if (key === "pendingDevopsEdits" || key === "pendingResume" || key === "devopsSessionRef" || key === "lastResurrection" || key === "presented") continue;
			if (JSON.stringify(a?.[key]) !== JSON.stringify(b?.[key])) {
				const value = b?.[key], prior = a?.[key];
				const text = (typeof value === "string" && (typeof prior === "string" || prior == null)) || (typeof prior === "string" && value == null);
				changes[key] = !a || !b ? true : text ? formatTextChange(prior ?? "", value ?? "") : typeof value === "string" ? value.slice(0, 160) : Array.isArray(value) ? `${value.length} items` : value ?? null;
			}
		}
		if (Object.keys(changes).length) events.push({ id, op: !a ? "created" : !b ? "removed" : "updated", changes });
	}
	if (events.length && previous.revision !== state.revision) events.push({ id: "index", op: "updated", changes: { revision: true } });
	return events;
}
