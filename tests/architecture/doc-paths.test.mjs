// Documentation-path ratchet: every backticked repo-relative path in the docs
// resolves on disk (a glob needs at least one match).

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const PREFIXES = ["src/", "host-omp/", "host-omp-ui/", "tests/", "scripts/", ".agent/", ".github/"];
const ROOT_FILES = ["AGENTS.md", "README.md", "CHANGELOG.md", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES", "package.json"];
const SELECTOR = /:\d+(?:-\d+)?$/;

function markdownUnder(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...markdownUnder(path));
		else if (entry.name.endsWith(".md")) out.push(path);
	}
	return out;
}

function docFiles() {
	return [join(ROOT, "AGENTS.md"), join(ROOT, "README.md"), ...markdownUnder(join(ROOT, ".agent", "skills"))].filter(existsSync);
}

/** Expand one `{a,b}` group. */
function expand(path) {
	const match = path.match(/^(.*)\{([^{}]+)\}(.*)$/);
	if (!match) return [path];
	return match[2].split(",").flatMap((part) => expand(`${match[1]}${part.trim()}${match[3]}`));
}

/** Backticked repo-relative paths: no URLs, commands, identifiers, or external paths. */
export function quotedPaths(text) {
	const found = new Set();
	for (const match of text.matchAll(/`([^`\n]+)`/g)) {
		const raw = match[1].trim();
		if (/\s/.test(raw) || raw.includes("://") || /[<>]/.test(raw)) continue;
		const path = raw.replace(SELECTOR, "");
		if (!PREFIXES.some((prefix) => path.startsWith(prefix)) && !ROOT_FILES.includes(path)) continue;
		for (const expanded of expand(path)) found.add(expanded);
	}
	return [...found].sort();
}

function globToRegExp(glob) {
	const source = glob
		.split("**/")
		.map((part) => part.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]"))
		.join("(?:.*/)?");
	return new RegExp(`^${source}$`);
}

export function resolves(path, root = ROOT) {
	if (!/[*?]/.test(path)) return existsSync(join(root, path.replace(/\/$/, "")));
	const fixed = path.split("/").findIndex((part) => /[*?]/.test(part));
	const base = join(root, ...path.split("/").slice(0, fixed));
	if (!existsSync(base)) return false;
	const re = globToRegExp(path);
	const walk = (dir, rel) =>
		readdirSync(dir, { withFileTypes: true }).some((entry) => {
			const next = `${rel}/${entry.name}`;
			if (re.test(next)) return true;
			return entry.isDirectory() && entry.name !== "node_modules" && walk(join(dir, entry.name), next);
		});
	return walk(base, path.split("/").slice(0, fixed).join("/"));
}

describe("documentation paths", () => {
	test("AGENTS.md and README.md are checked", () => {
		const names = docFiles().map((file) => file.slice(ROOT.length + 1));
		expect(names).toContain("AGENTS.md");
		expect(names).toContain("README.md");
	});

	test("every quoted repo path resolves on disk", () => {
		const missing = [];
		for (const file of docFiles()) {
			for (const path of quotedPaths(readFileSync(file, "utf8"))) {
				if (!resolves(path)) missing.push(`${file.slice(ROOT.length + 1)} -> ${path}`);
			}
		}
		expect(missing).toEqual([]);
	});

	test("the parser extracts paths and rejects a missing one", () => {
		const text = "see `src/engine.mjs:10-20`, `host-omp/src/**`, `bun run lint`, `https://x.y/src/a`, `src/nope/missing.mjs`, `onXxx`";
		const paths = quotedPaths(text);
		expect(paths).toEqual(["host-omp/src/**", "src/engine.mjs", "src/nope/missing.mjs"]);
		expect(resolves("src/engine.mjs")).toBe(true);
		expect(resolves("host-omp/src/**")).toBe(true);
		expect(resolves("src/nope/missing.mjs")).toBe(false);
		expect(resolves("src/nope/**")).toBe(false);
	});
});
