import { formatTextChange } from "./text-diff.mjs";
import { renderSkill } from "./kanban-document.mjs";
import { renderDevOpsChronicle } from "./chronicle.mjs";
import { DEFAULT_MODEL, normalizeModel } from "./primitives.mjs";
import { buildDevOpsPrompt, buildDevOpsResumePrompt, buildQaPrompt, buildQaReviewContext, projectSharedFiles, withChinese } from "./prompts.mjs";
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

export function planStageSpec(launch, summary, signal, chinese = true, defaultModel = null) {
	const isQa = launch.stage === "qa";
	const { card } = launch;
	const sessionRef = (isQa ? card.qaSessionRef : card.devopsSessionRef) ?? null;
	const resume = isQa ? null : launch.pendingResume;
	const chronicleFile = isQa && card.devopsSessionRef?.sessionFile;
	const requestedModel = isQa ? card.qaModel : card.model;
	const model = normalizeModel(requestedModel) ?? normalizeModel(defaultModel) ?? DEFAULT_MODEL;
	return { id: `${launch.card.id}:${launch.stage}#${launch.epoch}`, cardId: launch.card.id, stage: launch.stage,
		role: isQa ? "qa" : "devops", epoch: launch.epoch, label: `[${launch.card.id}] ${isQa ? "QA" : "DevOps"}: ${launch.card.title}`,
		document: renderSkill(launch.card),
		chronicleSource: chronicleFile ? { sessionFile: chronicleFile, cursor: sessionRef && card.qaChronicleCursor } : null,
		buildPrompt(files, fallbackDocument, changes, chronicle) {
			const { id } = card;
			const manifest = isQa ? card.qaContextManifest : card.devopsContextManifest;
			const context = files && projectSharedFiles(id, files, manifest);
			const shared = context?.fresh || `### kanban://${id}/SKILL.md\n${fallbackDocument}`;
			if (isQa) {
				const full = chronicle ? renderDevOpsChronicle(chronicle.messages) : "";
				const incremental = chronicle?.after != null
					? renderDevOpsChronicle(chronicle.messages, { after: chronicle.after, incremental: true }) : full;
				const resumePrompt = sessionRef && manifest && context ? buildQaReviewContext(context.changes, incremental) : null;
				return { prompt: withChinese(buildQaPrompt(card, summary, shared, full), chinese), resumePrompt: resumePrompt && withChinese(resumePrompt, chinese),
					contextManifest: context?.manifest ?? {}, chronicleCursor: chronicle?.cursor ?? null, allowResume: Boolean(resumePrompt) };
			}
			const resumeBase = buildDevOpsResumePrompt(id, resume, context ? null : changes);
			const resumePrompt = resumeBase && [resumeBase, context?.changes].filter(Boolean).join("\n\n");
			const prompt = [
				buildDevOpsPrompt(launch.card, summary, shared),
				resume?.kind !== "qa-revise" ? resumeBase : null,
			].filter(Boolean).join("\n\n");
			return { prompt: withChinese(prompt, chinese), resumePrompt: resumePrompt && withChinese(resumePrompt, chinese), contextManifest: context?.manifest ?? {}, allowResume: Boolean(resumePrompt && sessionRef) };
		},
		sessionRef, readOnly: isQa,
		captureChanges: Boolean(resume),
		model, signal };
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
			if (key === "pendingFileChanges" || key === "pendingResume" || key.endsWith("SessionRef") || key === "qaChronicleCursor" || key.endsWith("ContextManifest") || key.endsWith("Deliverable") || key === "lastResurrection" || key === "presented") continue;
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
