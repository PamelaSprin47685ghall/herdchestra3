/** Write-lock footprint calculation and conflict policy (no queue state). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { extractInputPaths } from "../domain/write-footprint.mjs";
export { abortedError, covers, footprintsConflict, EXCLUSIVE, extractInputPaths, isWriteTool } from "../domain/write-footprint.mjs";

function isFile(target) {
	try { return fs.statSync(target).isFile(); }
	catch { return false; }
}

/** Canonicalize an existing path, or its deepest existing parent. */
function canonicalize(target, links = 40) {
	try {
		return fs.realpathSync.native(target);
	} catch {
		let current = target;
		const segments = [];
		for (;;) {
			const parent = path.dirname(current);
			if (parent === current) return target;
			// realpath also fails when the link itself exists but its destination
			// does not. Resolve that destination before rebuilding missing suffixes.
			try {
				const destination = fs.readlinkSync(current);
				if (links === 0) return null;
				const base = canonicalize(parent, links - 1);
				return base && canonicalize(path.resolve(base, destination, ...segments), links - 1);
			} catch (error) {
				if (!["ENOENT", "ENOTDIR", "EINVAL"].includes(error.code)) return null;
			}
			segments.unshift(path.basename(current));
			try {
				return path.join(fs.realpathSync.native(parent), ...segments);
			} catch {
				current = parent;
			}
		}
	}
}

/**
 * Canonical lock key, or null when no stable file key can be named.
 * Internal URLs use their text as the key; unknown `~user` homes do not guess.
 */
export function normalizeTargetPath(raw, cwd) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return `url:${trimmed}`;
	const base = typeof cwd === "string" && cwd.trim() !== "" ? cwd : null;
	let expanded = trimmed;
	if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
		expanded = os.homedir() + expanded.slice(1);
	} else if (/^~[^/\\]/.test(expanded)) {
		return null;
	}
	if (expanded === "/" || expanded === "//") return base ? canonicalize(path.resolve(base)) : null;
	const isDrive = /^[A-Za-z]:[\\/]/.test(expanded);
	const isAbsolute = isDrive || expanded.startsWith("/");
	let resolved;
	if (isDrive && process.platform !== "win32") resolved = expanded;
	else if (isAbsolute) resolved = path.resolve(expanded);
	else {
		if (!base) return null;
		resolved = path.resolve(base, expanded);
	}
	if (!isDrive) {
		const at = resolved.indexOf(":");
		if (at > 0) {
			const container = resolved.slice(0, at);
			const member = resolved.slice(at + 1);
			if (member !== "" && !isFile(resolved) && isFile(container)) return canonicalize(container);
		}
	}
	return canonicalize(resolved);
}

const GLOB_METACHARS = /[*?\[\]{}]/;

function astFootprint(args, cwd) {
	const paths = args?.paths;
	if (!Array.isArray(paths) || paths.length === 0) return null;
	const keys = new Set();
	for (const raw of paths) {
		if (typeof raw !== "string") return null;
		const trimmed = raw.trim();
		if (GLOB_METACHARS.test(trimmed)) return null;
		if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return null;
		const key = normalizeTargetPath(trimmed, cwd);
		if (!key || key.startsWith("url:")) return null;
		if (!isFile(key)) return null;
		keys.add(key);
	}
	return [...keys].sort();
}

function editFootprint(args, cwd) {
	const rawPath = typeof args?.path === "string" && args.path.trim() !== "" ? args.path : null;
	let raws = null;
	if (rawPath !== null) {
		raws = [rawPath];
		if (Array.isArray(args?.edits)) {
			for (const edit of args.edits) {
				if (!edit || typeof edit !== "object") continue;
				for (const field of ["rename", "move", "to", "path"]) {
					const value = edit[field];
					if (typeof value === "string" && value.trim() !== "") raws.push(value);
				}
			}
		}
	} else if (typeof args?.input === "string" && args.input.trim() !== "") {
		raws = extractInputPaths(args.input);
	}
	if (raws === null || raws.length === 0) return null;
	const keys = new Set();
	for (const raw of raws) {
		const key = normalizeTargetPath(raw, cwd);
		if (!key) return null;
		keys.add(key);
	}
	return [...keys].sort();
}

/** Footprint `{ exclusive, keys }`; unknown shapes fall back to exclusive. */
export function targetKeys(name, args, cwd) {
	if (name === "manage_skill") return { exclusive: true, keys: [] };
	if (name === "ast_edit") {
		const keys = astFootprint(args, cwd);
		return keys ? { exclusive: false, keys } : { exclusive: true, keys: [] };
	}
	if (name === "write") {
		const key = normalizeTargetPath(args?.path, cwd);
		return key ? { exclusive: false, keys: [key] } : { exclusive: true, keys: [] };
	}
	if (name === "edit" || name === "apply_patch") {
		const keys = editFootprint(args, cwd);
		return keys ? { exclusive: false, keys } : { exclusive: true, keys: [] };
	}
	return { exclusive: true, keys: [] };
}

