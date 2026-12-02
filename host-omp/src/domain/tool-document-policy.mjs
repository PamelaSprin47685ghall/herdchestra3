/** File-tool roles and the skill-style kanban namespace. */
const FILE_TOOLS = new Set(["read", "edit", "write"]);
const EDIT_TARGET = /^(?:(?<prefix>\[)(?<header>[^\r\n\]]+?)(?<suffix>(?:#[\da-f]{4})?\][ \t]*)|(?<leader>[ \t]*MV[ \t]+|\*\*\*[ \t]+(?:Add File:|Update File:|Delete File:|Move to:)[ \t]*)(?<target>[^\r\n]+))(?=\r?$)/gim;
const MAGIC_EDIT_TARGET = /^(?<leader># +)(?<target>\S[^\r\n]*)(?=\r?$)/gm;

export function unwrapPath(path) {
	return /^\[(?:([^\r\n]+)#[\da-f]{4}|([^#\r\n]+))\]$/i.exec(path.trimEnd())?.slice(1).find(Boolean) ?? path;
}

function* inputMatches(input, mode) {
	if (mode !== "magic") { yield* input.matchAll(EDIT_TARGET); return; }
	let fenced = false;
	for (const match of input.matchAll(/^(?:[ \t]*```[^\r\n]*|# +\S[^\r\n]*)(?=\r?$)/gm)) {
		if (match[0].trimStart().startsWith("```")) fenced = !fenced;
		else if (!fenced) {
			const header = [...match[0].matchAll(MAGIC_EDIT_TARGET)][0];
			header.index = match.index;
			yield header;
		}
	}
}
function unquote(target) {
	const trimmed = target.trim();
	return /^(["'])[^\r\n]*\1$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
}

const EDIT_PATH_KEYS = ["rename", "move", "to", "path"];
export const ENTITY_ID = /^[KT]-\d+$/;

export function isKanbanPath(value) {
	return typeof value === "string" && value.trimStart().startsWith("kanban://");
}

export function parseKanbanUri(uri) {
	if (!isKanbanPath(uri)) throw new Error("Invalid Kanban URI.");
	const raw = uri.trim().slice("kanban://".length);
	const parts = raw.split("/").map(decodeURIComponent);
	let owner;
	if (parts[0]?.startsWith("peer:")) {
		owner = parts.shift().slice(5);
		if (!/^[\da-z-]+$/i.test(owner) || !parts.length) throw new Error("Invalid Kanban peer path.");
	}
	const directory = parts.at(-1) === "";
	if (directory) parts.pop();
	if (parts.some((part) => !part || part === "." || part === ".." || /[/\\\x00-\x1f\x7f]/.test(part) || /^[a-z]:/i.test(part))) {
		throw new Error("Invalid Kanban path: expected a contained relative path.");
	}
	if (!owner && (!parts.length || (!directory && parts.length === 1 && parts[0] === "index"))) return { entity: "index" };
	if (!parts.length) throw new Error("A Kanban peer file or directory is required.");
	const entity = ENTITY_ID.test(parts[0]) ? parts.shift() : undefined;
	if (entity && !parts.length && !directory) parts.push("SKILL.md");
	return { entity, owner, parts, directory };
}

export function documentDescription(role, name) {
	if (!FILE_TOOLS.has(name)) return undefined;
	const namespace = "kanban:// is a file namespace: kanban://K-001 opens SKILL.md, and kanban://K-001/ is its directory. Skill YAML name and description are optional conventions.";
	if (name === "read") return "All kanban:// paths are readable; reading local cards or triage subscribes you to changes. Read kanban:// for the index. " + namespace;
	if (role === "steward") return "Write only local kanban:// files (including role deliverables); the index and peers are read-only.";
	return `Write only kanban://K-xxx/${role}/** for your assigned card${role === "devops" ? ", or ordinary repository files" : "; repository files are read-only"}.`;
}

export function pathTargets(name, params, mode) {
	const paths = [];
	if (typeof params?.path === "string") paths.push(unwrapPath(params.path));
	if (name === "edit" && Array.isArray(params?.edits)) {
		for (const edit of params.edits) for (const key of EDIT_PATH_KEYS) if (typeof edit?.[key] === "string") paths.push(unwrapPath(edit[key]));
	}
	if (name === "edit" && typeof params?.input === "string") {
		for (const { groups } of inputMatches(params.input, mode)) paths.push(groups.header ?? (mode === "magic" ? groups.target.trimEnd() : unquote(groups.target)));
	}
	return paths;
}

export function documentDenial({ role, cardId }, name, params, mode, nativePaths = []) {
	if (!FILE_TOOLS.has(name)) return undefined;
	const paths = [...pathTargets(name, params, mode), ...nativePaths.map(unwrapPath)];
	if (name === "read") {
		if (role === "steward" && paths.some((target) => !isKanbanPath(target))) return "Steward reads only kanban:// paths.";
		return;
	}
	if (role !== "devops" && !paths.length) return "An explicit writable kanban:// path is required.";
	for (const target of paths) {
		if (!isKanbanPath(target)) {
			if (role !== "devops") return "Local repository files are read-only for this role.";
			continue;
		}
		let uri;
		try { uri = parseKanbanUri(target); } catch (error) { return error.message; }
		if (uri.owner || uri.entity === "index") return "Kanban index and peer files are read-only.";
		if (role !== "steward" && (uri.entity !== cardId || uri.parts[0] !== role || uri.parts.length < 2)) {
			return `Write only kanban://${cardId}/${role}/ files.`;
		}
	}
}

export function hasKanbanTarget(name, params, mode) {
	return FILE_TOOLS.has(name) && pathTargets(name, params, mode).some(isKanbanPath);
}

// Leave all native grammar intact except the actual path operands.
export function translateToolPaths(name, params, translate, mode) {
	let next = params;
	const path = typeof params.path === "string" && unwrapPath(params.path);
	if (isKanbanPath(path)) next = { ...params, path: translate(path) };
	if (name !== "edit") return next;
	if (Array.isArray(params.edits) && params.edits.some((edit) => EDIT_PATH_KEYS.some((key) => typeof edit?.[key] === "string" && isKanbanPath(unwrapPath(edit[key]))))) {
		next = { ...next, edits: params.edits.map((edit) => {
			let translated = edit;
			for (const key of EDIT_PATH_KEYS) if (typeof edit?.[key] === "string" && isKanbanPath(unwrapPath(edit[key]))) translated = { ...translated, [key]: translate(unwrapPath(edit[key])) };
			return translated;
		}) };
	}
	if (typeof params.input === "string") {
		let input = "";
		let end = 0;
		for (const { 0: line, index, groups: { prefix, header, suffix, leader, target } } of inputMatches(params.input, mode)) {
			const raw = header ?? (mode === "magic" ? target.trimEnd() : unquote(target));
			if (!isKanbanPath(raw)) continue;
			const file = translate(raw);
			input += params.input.slice(end, index) + (prefix ? prefix + file + suffix : leader + (/^\s*MV\s/i.test(leader) && /\s/.test(file) ? JSON.stringify(file) : file));
			end = index + line.length;
		}
		if (end) next = { ...next, input: input + params.input.slice(end) };
	}
	return next;
}

export function kanbanTargets(name, params, mode) {
	return [...new Set(pathTargets(name, params, mode).filter(isKanbanPath))];
}

export function skillFrontmatter(text) {
	try {
		const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
		if (header?.index !== 0) return {};
		const data = Bun.YAML.parse(header[1]);
		const string = (key) => typeof data?.[key] === "string" ? data[key].trim() : undefined;
		return { name: string("name"), description: string("description") };
	} catch { return {}; }
}

export function result(text, details, isError = false) {
	return { content: [{ type: "text", text }], details, ...(isError ? { isError } : {}) };
}

export function documentError(message, code = "ROLE_FORBIDDEN") {
	return result(message, { code }, true);
}
