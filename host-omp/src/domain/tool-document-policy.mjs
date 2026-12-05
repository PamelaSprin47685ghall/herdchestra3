/**
 * File-tool path extraction and role policy for the `todo://` virtual whiteboard.
 * Pure synchronous domain — zero I/O, zero ambient effects.
 */

const FILE_TOOLS = new Set(["read", "edit", "write"]);
const EDIT_TARGET = /^(?:(?<prefix>\[)(?<header>[^\r\n\]]+?)(?<suffix>(?:#[\da-f]{4})?\][ \t]*)|(?<leader>[ \t]*MV[ \t]+|\*\*\*[ \t]+(?:Add File:|Update File:|Delete File:|Move to:)[ \t]*)(?<target>[^\r\n]+))(?=\r?$)/gim;
const MAGIC_EDIT_TARGET = /^(?<leader># +)(?<target>\S[^\r\n]*)(?=\r?$)/gm;
const EDIT_PATH_KEYS = ["rename", "move", "to", "path"];

export function unwrapPath(path) {
	return /^\[(?:([^\r\n]+)#[\da-f]{4}|([^#\r\n]+))\]$/i.exec(path.trimEnd())?.slice(1).find(Boolean) ?? path;
}

function* inputMatches(input, mode) {
	if (mode !== "magic") {
		yield* input.matchAll(EDIT_TARGET);
		return;
	}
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

export function isTodoPath(value) {
	return typeof value === "string" && value.trimStart().startsWith("todo://");
}

export function documentDescription(role, name) {
	if (!FILE_TOOLS.has(name)) return undefined;
	const shared =
		"todo:// is the shared whiteboard (no directory listing; YAML is read-only): read todo://T-001 for YAML or todo://T-001/value for raw field text; create Todos via todo://new:<slug>/key + /value.";
	if (name === "read") {
		return role === "steward"
			? `Steward reads only known todo:// paths. ${shared}`
			: `Read repository files or known todo:// paths. ${shared}`;
	}
	if (role === "steward") {
		return "Steward writes/edits only concrete todo:// field paths (/key, /value, /depend, /status, /note); YAML whole-item paths are read-only.";
	}
	return "Write/edit ordinary repository files, or create deduced Todos on todo://new:<slug>/{key,value,depend,note} (Todo /status is Steward-only).";
}

export function pathTargets(name, params, mode) {
	const paths = [];
	if (typeof params?.path === "string") paths.push(unwrapPath(params.path));
	if (name === "edit" && Array.isArray(params?.edits)) {
		for (const edit of params.edits) {
			for (const key of EDIT_PATH_KEYS) {
				if (typeof edit?.[key] === "string") paths.push(unwrapPath(edit[key]));
			}
		}
	}
	if (name === "edit" && typeof params?.input === "string") {
		for (const { groups } of inputMatches(params.input, mode)) {
			paths.push(groups.header ?? (mode === "magic" ? groups.target.trimEnd() : unquote(groups.target)));
		}
	}
	return paths;
}

export function documentDenial({ role }, name, params, mode, nativePaths = []) {
	if (!FILE_TOOLS.has(name)) return undefined;
	const paths = [...pathTargets(name, params, mode), ...nativePaths.map(unwrapPath)];
	if (role === "steward") {
		if (paths.length === 0 || paths.some((target) => !isTodoPath(target))) {
			return "Steward reads and writes only todo:// paths.";
		}
		return undefined;
	}
	// Do not allow mixing todo:// virtual paths and physical repository paths in one multi-file edit.
	const hasTodo = paths.some(isTodoPath);
	const hasRepo = paths.some((target) => !isTodoPath(target));
	if (hasTodo && hasRepo) {
		return "Cannot mix todo:// whiteboard paths and repository file paths in a single edit call.";
	}
	return undefined;
}

export function hasTodoTarget(name, params, mode) {
	return FILE_TOOLS.has(name) && pathTargets(name, params, mode).some(isTodoPath);
}

export function todoTargets(name, params, mode) {
	return [...new Set(pathTargets(name, params, mode).filter(isTodoPath))];
}

export function translateToolPaths(name, params, translate, mode) {
	let next = params;
	const path = typeof params.path === "string" && unwrapPath(params.path);
	if (isTodoPath(path)) next = { ...params, path: translate(path) };
	if (name !== "edit") return next;
	if (
		Array.isArray(params.edits) &&
		params.edits.some((edit) => EDIT_PATH_KEYS.some((key) => typeof edit?.[key] === "string" && isTodoPath(unwrapPath(edit[key]))))
	) {
		next = {
			...next,
			edits: params.edits.map((edit) => {
				let translated = edit;
				for (const key of EDIT_PATH_KEYS) {
					if (typeof edit?.[key] === "string" && isTodoPath(unwrapPath(edit[key]))) {
						translated = { ...translated, [key]: translate(unwrapPath(edit[key])) };
					}
				}
				return translated;
			}),
		};
	}
	if (typeof params.input === "string") {
		let input = "";
		let end = 0;
		for (const {
			0: line,
			index,
			groups: { prefix, header, suffix, leader, target },
		} of inputMatches(params.input, mode)) {
			const raw = header ?? (mode === "magic" ? target.trimEnd() : unquote(target));
			if (!isTodoPath(raw)) continue;
			const file = translate(raw);
			input +=
				params.input.slice(end, index) +
				(prefix ? prefix + file + suffix : leader + (/^\s*MV\s/i.test(leader) && /\s/.test(file) ? JSON.stringify(file) : file));
			end = index + line.length;
		}
		if (end) next = { ...next, input: input + params.input.slice(end) };
	}
	return next;
}

export function result(text, details, isError = false) {
	return { content: [{ type: "text", text }], details, ...(isError ? { isError } : {}) };
}

export function documentError(message, code = "ROLE_FORBIDDEN") {
	return result(message, { code }, true);
}
