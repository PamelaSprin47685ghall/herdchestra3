import { documentError, kanbanTargets, parseKanbanUri, result, translateToolPaths } from "../domain/tool-document-policy.mjs";
import path from "node:path";
import { fileSnapshot } from "./storage.mjs";

const LINE_RANGE = "(?:\\d+(?:-\\d*|\\+\\d+)?|-\\d+)";
const LINE_SELECTOR = `${LINE_RANGE}(?:,${LINE_RANGE})*`;
const READ_SELECTOR = new RegExp(`:(?:raw(?::${LINE_SELECTOR})?|${LINE_SELECTOR}(?::raw)?)$`);
const decoder = new TextDecoder("utf-8", { fatal: true });
const utf8 = new TextEncoder();

// OMP tags the bytes against the native path. Keep the tag, but give the
// model an editable Kanban path instead of a forbidden physical operand.
function aliasHashlineResult(out, aliases) {
	if (!out?.content?.some((part) => part.type === "text" && part.text.startsWith("["))) return out;
	return { ...out, content: out.content.map((part) => {
		if (part.type !== "text") return part;
		const text = part.text.replace(/^\[([^\n\]]+?)(#[a-f\d]{4,})?\](?=\n)/gim, (line, file, tag = "") => {
			const uri = aliases.get(file);
			return uri ? `[${uri}${tag}]` : line;
		});
		return text === part.text ? part : { ...part, text };
	}) };
}

function oneLine(text) { return text.replace(/\s+/g, " "); }

async function indexLines(engine, storage) {
	const board = engine.station.snapshot();
	const peers = await storage.peers();
	async function entries({ cards, triage }, owner) {
		return Promise.all([...cards, ...triage].map(async (item) => {
			const name = await storage.skillSummary(item.id, owner, item.title);
			const uri = `kanban://${owner ? `peer:${owner}/` : ""}${item.id}`;
			const lines = [`${uri} ${item.column ?? item.kind} — ${oneLine(name).slice(0, 200)}`];
			if (item.column) {
				for (const role of ["devops", "qa"]) {
					const summary = await storage.skillSummary(item.id, owner, undefined, role);
					if (summary != null) lines.push(`  ${uri}/${role}/SKILL.md${summary ? ` — ${oneLine(summary).slice(0, 200)}` : ""}`);
				}
			}
			return lines;
		}));
	}
	const local = await entries(board);
	const remote = await Promise.all(peers.map(({ id, board }) => entries(board, id)));
	return [`# Kanban rev:${board.revision}`, ...local.flat(), ...(remote.length ? ["## Peers (read-only)", ...remote.flat(2)] : [])];
}

export async function renderBaseline(engine, storage, { counts, revision, index, subscribed, total }) {
	const project = async ({ id, title, status }) => {
		const summary = oneLine(await storage.skillSummary(id, undefined, title)).slice(0, 64);
		return `kanban://${id} ${status} — ${summary}`;
	};
	const [entries, followed] = await Promise.all([Promise.all(index.map(project)), Promise.all(subscribed.map(project))]);
	const view = { revision, counts, index: entries, subscribed: followed, omitted: total - entries.length };
	for (;;) {
		const yaml = engine.formatYaml(view);
		if (utf8.encode(yaml).length <= 2048) return yaml;
		if (entries.length) { entries.pop(); view.omitted++; }
		else followed.pop();
	}
}

function changedBytes(before, after) {
	return Buffer.isBuffer(before) && Buffer.isBuffer(after) ? !before.equals(after) : before !== after;
}

function diffInput(value) {
	if (typeof value === "string") return { bytes: Number(value.split(":", 2)[1]) };
	if (value === null) return null;
	try { return decoder.decode(value); } catch { return { bytes: value.length }; }
}

export async function invokeKanbanFile({ engine, storage, subscribe }, { role }, name, params, invoke, lock, mode) {
	const targets = new Map();
	try {
		for (const raw of kanbanTargets(name, params, mode)) {
			const uri = raw.trim();
			const selector = name === "read" ? READ_SELECTOR.exec(uri)?.[0] ?? "" : "";
			const resolved = parseKanbanUri(selector ? uri.slice(0, -selector.length) : uri);
			if (resolved.entity === "index") {
				if (name !== "read") return documentError("Kanban index is read-only.");
				const lines = await indexLines(engine, storage);
				const offset = params.offset ?? 1;
				const text = lines.slice(offset - 1, params.limit == null ? undefined : offset - 1 + params.limit).join("\n");
				subscribe("index");
				return result(text, { kind: "url", url: raw, raw: true, displayContent: { text, startLine: offset } });
			}
			if (resolved.owner && name !== "read") return documentError("Peer files are read-only.");
			if (name !== "read" && role !== "steward") resolved.scope = role;
			const file = await storage.resolveFile(resolved);
			targets.set(raw, { ...resolved, uri: selector ? uri.slice(0, -selector.length) : uri, file, nativePath: file + selector });
		}
	} catch (error) {
		return documentError(error.message, "INVALID_PATH");
	}
	const aliases = new Map();
	for (const { file, uri } of targets.values()) {
		aliases.set(file, uri);
		aliases.set(path.relative(storage.paths.root, file), uri);
	}
	const translated = translateToolPaths(name, params, (raw) => targets.get(raw).nativePath, mode);
	if (name === "read") {
		const out = await invoke(translated);
		if (!out?.isError) for (const { entity, owner } of targets.values()) if (!owner && entity) subscribe(entity);
		return aliasHashlineResult(out, aliases);
	}
	const tracked = [...new Map([...targets.values()].map((target) => [target.file, target])).values()];
	return lock(translated, async () => {
		const before = await Promise.all(tracked.map(({ file }) => fileSnapshot(file)));
		const out = await invoke(translated);
		if (out?.isError) return out;
		for (const [i, { file, entity, parts }] of tracked.entries()) {
			const after = await fileSnapshot(file);
			if (!changedBytes(before[i], after)) continue;
			const uri = "kanban://" + (entity ? entity + "/" : "") + parts.map(encodeURIComponent).join("/");
			engine.recordKanbanFileChange({ entity, file: uri, before: diffInput(before[i]), after: diffInput(after) });
		}
		return aliasHashlineResult(out, aliases);
	});
}
