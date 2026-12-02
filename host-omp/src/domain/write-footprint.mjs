/** Write-lock footprint calculation and conflict policy (no queue state). */
export const WRITE_TOOLS = new Set(["edit", "write", "ast_edit", "apply_patch", "manage_skill"]);
export const EXCLUSIVE = "*";

export function isWriteTool(name) {
	return WRITE_TOOLS.has(name);
}

export function abortedError(signal) {
	if (signal?.reason instanceof Error) return signal.reason;
	const error = new Error("Tool call aborted before it ran.");
	error.name = "AbortError";
	error.code = "TOOL_ABORTED";
	return error;
}

const PATCH_FILE_HEADER = /^\*\*\*[ \t]+(?:Add|Update|Delete) File:[ \t]*(.*)$/;
const PATCH_MOVE_HEADER = /^\*\*\*[ \t]+Move to:[ \t]*(.*)$/;
const PATCH_KNOWN_HEADER = /^\*\*\*[ \t]+(?:Begin Patch|End Patch|End of File)[ \t]*$/;
const HASHLINE_HEADER = /^\[([^\]#\r\n]+)#[0-9a-fA-F]{4,}\][ \t]*$/;
const HASHLINE_MOVE = /^[ \t]*MV[ \t]+(.+)$/;

/** Patch targets, or null when the native grammar cannot be named safely. */
export function extractInputPaths(input) {
	if (typeof input !== "string") return null;
	if (/\*\*\*[ \t]*Replace Block:/.test(input) || /\*\*\*[ \t]*Find/.test(input)) return null;
	const paths = [];
	let sawHeader = false;
	let hashline = false;
	for (const line of input.split(/\r?\n/)) {
		const file = PATCH_FILE_HEADER.exec(line);
		if (file) {
			sawHeader = true;
			const target = file[1].trim();
			if (target === "") return null;
			paths.push(target);
			continue;
		}
		const move = PATCH_MOVE_HEADER.exec(line);
		if (move) {
			sawHeader = true;
			const target = move[1].trim();
			if (target === "") return null;
			paths.push(target);
			continue;
		}
		const header = HASHLINE_HEADER.exec(line);
		if (header) {
			sawHeader = true;
			hashline = true;
			paths.push(header[1].trim());
			continue;
		}
		if (hashline) {
			const mv = HASHLINE_MOVE.exec(line);
			if (mv) {
				const target = mv[1].trim();
				if (target === "") return null;
				paths.push(target);
				continue;
			}
		}
		if (line.startsWith("***") && !PATCH_KNOWN_HEADER.test(line)) return null;
	}
	if (!sawHeader || paths.length === 0) return null;
	return paths;
}

/** True when two footprints may not run concurrently. */
export function footprintsConflict(left, right) {
	if (left.exclusive || right.exclusive) return true;
	for (const key of left.keys) if (right.keySet.has(key)) return true;
	return false;
}

/** True when outer already owns every target inner needs (nested reentrancy). */
export function covers(outer, inner) {
	if (outer.exclusive) return true;
	if (inner.exclusive) return false;
	for (const key of inner.keys) if (!outer.keySet.has(key)) return false;
	return true;
}
