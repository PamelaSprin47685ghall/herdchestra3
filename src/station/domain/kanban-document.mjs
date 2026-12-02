// Canonical virtual documents for the collective-memory board.
import { failure, normalizeEstimate, ok, timeAppraisal } from "./primitives.mjs";

const CARD_SECTIONS = new Set(["mission", "guards", "checks", "scope", "notes", "devops-report", "feedback", "report"]);
const TRIAGE_SECTIONS = new Set(["body", "scope"]);
const HEADINGS = { mission: "Mission", guards: "Guards", checks: "Checks", scope: "Scope", notes: "Notes", "devops-report": "DevOps report", feedback: "QA feedback", report: "Delivery report", body: "Body" };

export function parseKanbanUri(uri) {
	if (typeof uri !== "string") return failure("INVALID_URI", "Invalid kanban URI.");
	const match = /^kanban:\/\/(index|[KT]-\d+)?(?:#([a-z-]+))?$/.exec(uri);
	if (!match) return failure("INVALID_URI", "Invalid kanban URI.");
	const entity = match[1] || "index";
	const section = match[2] || null;
	if (section && !(entity.startsWith("K-") ? CARD_SECTIONS : entity.startsWith("T-") ? TRIAGE_SECTIONS : new Set()).has(section)) return failure("INVALID_URI", "Unknown section.");
	return ok({ entity, section });
}

function list(items) { return (items ?? []).map((item) => `- ${item}`).join("\n"); }
function fields(item, entity) {
	return entity.startsWith("K-") ? { mission: item.mission, guards: list(item.guards), checks: list(item.checks), scope: list(item.scope), notes: item.note ?? "", "devops-report": item.devopsReport ?? "", feedback: item.lastFeedback ?? "", report: item.report ?? "" } : { body: item.body, scope: list(item.scope) };
}
export function renderKanbanDocument(state, uri, { offset = 1, limit, peerLines = [] } = {}) {
	const parsed = parseKanbanUri(uri);
	if (!parsed.ok) return parsed;
	const { entity, section } = parsed;
	let content;
	if (entity === "index") {
		const counts = {};
		for (const card of state.cards) counts[card.column] = (counts[card.column] ?? 0) + 1;
		content = [`# Kanban rev:${state.revision} triage:${state.triage.length} ${Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(" ")} pause:${Boolean(state.enginePaused || state.globalPause)}`, ...state.cards.map((c) => `${c.id} ${c.column} g${c.gen} r${c.revisions} — ${c.title}`), ...state.triage.map((t) => `${t.id} ${t.kind} — ${t.title}`), ...peerLines].join("\n");
	} else {
		const item = (entity.startsWith("K-") ? state.cards : state.triage).find((entry) => entry.id === entity);
		if (!item) return failure("NOT_FOUND", `Unknown entity ${entity}.`);
		const data = fields(item, entity);
		if (section) content = data[section];
		else {
			const metadata = entity.startsWith("K-") ? `@id ${item.id} | @column ${item.column} | @gen ${item.gen} | @rev ${item.revisions} | @epoch ${item.epoch} | @board ${state.revision} | @owner ${item.ownerId ?? "local"}${item.estimatedMinutes ? ` | @estimate ${item.estimatedMinutes}m` : ""}${timeAppraisal(item, item.finishedAt ?? (item.column === "in-review" ? item.updatedAt : null)) ? ` | @appraisal ${timeAppraisal(item, item.finishedAt ?? item.updatedAt)}` : ""}` : `@id ${item.id} | @kind ${item.kind} | @board ${state.revision}`;
			const usage = item.contextUsage;
			const context = usage ? ` | @contextUsage ${usage.tokens} tokens${usage.percent == null ? "" : ` (${usage.percent}%)`}` : "";
			content = [`# ${item.id} — ${item.title}`, metadata + context, ...Object.entries(data).map(([key, value]) => `## ${HEADINGS[key]}\n${value}`)].join("\n\n");
		}
	}
	if (!Number.isInteger(offset) || offset < 1 || (limit !== undefined && (!Number.isInteger(limit) || limit < 1))) return failure("INVALID_RANGE", "offset and limit must be positive integers.");
	return ok({ entity, section, content: content.split("\n").slice(offset - 1, limit === undefined ? undefined : offset - 1 + limit).join("\n"), revision: state.revision });
}

export function applyKanbanEdit(doc, { oldText, newText, section } = {}) {
	if (typeof doc !== "string" || typeof oldText !== "string" || !oldText || typeof newText !== "string") return failure("INVALID_EDIT", "An exact nonempty oldText and newText are required.");
	let start = 0, end = doc.length;
	if (section) {
		const heading = HEADINGS[section];
		if (!heading) return failure("INVALID_SECTION", "Unknown section.");
		const marker = `## ${heading}\n`;
		start = doc.indexOf(marker);
		if (start < 0) return failure("INVALID_SECTION", "Section not found.");
		start += marker.length;
		const next = doc.indexOf("\n\n## ", start);
		if (next >= 0) end = next;
	}
	const part = doc.slice(start, end);
	const at = part.indexOf(oldText);
	if (at < 0 || part.indexOf(oldText, at + 1) >= 0) return failure("INVALID_EDIT", "oldText must match exactly once.");
	return ok({ content: doc.slice(0, start + at) + newText + doc.slice(start + at + oldText.length) });
}

export function parseKanbanWrite(content) {
	if (typeof content !== "string") return failure("INVALID_DOCUMENT", "Document must be text.");
	const header = /^# (K-\d+) — (.+)\n\n([^\n]+)\n\n/.exec(content);
	if (!header) return failure("INVALID_DOCUMENT", "Invalid card header.");
	const chunks = content.slice(header[0].length).split(/\n\n## /);
	if (!chunks[0].startsWith("## ")) return failure("INVALID_DOCUMENT", "Missing sections.");
	chunks[0] = chunks[0].slice(3);
	const values = {};
	for (const chunk of chunks) {
		const pos = chunk.indexOf("\n");
		if (pos < 0 || Object.hasOwn(values, chunk.slice(0, pos))) return failure("INVALID_DOCUMENT", "Invalid sections.");
		values[chunk.slice(0, pos)] = chunk.slice(pos + 1);
	}
	if (Object.values(HEADINGS).slice(0, 8).some((key) => !Object.hasOwn(values, key)) || Object.keys(values).length !== 8) return failure("INVALID_DOCUMENT", "Invalid sections.");
	const parseList = (s) => s ? s.split("\n").map((line) => line.startsWith("- ") ? line.slice(2) : null) : [];
	const guards = parseList(values.Guards), checks = parseList(values.Checks), scope = parseList(values.Scope);
	const estimateMatch = /(?:^| \| )@estimate ([^|]+?)(?= \| |$)/.exec(header[3]);
	const estimatedMinutes = estimateMatch ? normalizeEstimate(estimateMatch[1].trim()) : null;
	if (estimateMatch && !estimatedMinutes) return failure("INVALID_DOCUMENT", "Invalid estimate.");
	if (!header[2].trim() || !values.Mission.trim() || !guards.length || !checks.length || [...guards, ...checks, ...scope].some((v) => !v)) return failure("INVALID_DOCUMENT", "Invalid editable fields.");
	return ok({ id: header[1], metadata: header[3].replace(/ \| @estimate [^|]+?(?= \| |$)/, ""), estimatedMinutes, title: header[2], mission: values.Mission, guards, checks, scope, note: values.Notes, devopsReport: values["DevOps report"], lastFeedback: values["QA feedback"], report: values["Delivery report"] });
}
