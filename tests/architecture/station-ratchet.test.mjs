// Ticket Station Method synchronous ratchet for src/station/**.

import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const STATION_DIR = join(ROOT, "src", "station");
const DOMAIN_DIR = join(STATION_DIR, "domain");

function codeOnly(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "")
		.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, "");
}

function sourceFiles(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sourceFiles(path));
		else if (entry.name.endsWith(".mjs")) out.push(path);
	}
	return out;
}

function importSpecifiers(source) {
	return [...source.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((m) => m[1]);
}

test("src/station/** contains zero async or await keywords", () => {
	const files = sourceFiles(STATION_DIR);
	expect(files.length).toBeGreaterThan(0);
	const offenders = [];
	for (const file of files) {
		const code = codeOnly(readFileSync(file, "utf8"));
		if (/\basync\b/.test(code)) offenders.push(`${file}: async`);
		if (/\bawait\b/.test(code)) offenders.push(`${file}: await`);
	}
	expect(offenders).toEqual([]);
});

test("station modules never import filesystem capabilities", () => {
	for (const file of sourceFiles(STATION_DIR)) {
		expect(readFileSync(file, "utf8")).not.toMatch(/["'](?:node:)?fs(?:\/[^"']*)?["']/);
	}
});

test("src/station/domain/** points strictly one way (no station, ticket, tool, or engine imports)", () => {
	const files = sourceFiles(DOMAIN_DIR);
	expect(files.length).toBeGreaterThan(0);
	const offenders = [];
	for (const file of files) {
		for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
			if (!spec.startsWith("./")) offenders.push(`${file} -> ${spec}`);
		}
	}
	expect(offenders).toEqual([]);
});
