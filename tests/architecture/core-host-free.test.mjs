// Package & layering boundary ratchets for Herdchestra 3 core.

import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { HOST_CONTRACT, TICKET_CONTRACT, createEngine, shapeHost } from "../../src/engine.mjs";

const ROOT = join(import.meta.dir, "..", "..");
const CORE = join(ROOT, "src");
const HOST = join(ROOT, "host-omp");

function codeOnly(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "")
		.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, "")
		.replace(/\?\./g, ".");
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
	const specs = [];
	for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) specs.push(match[1]);
	for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.push(match[1]);
	return specs;
}

test("src/index.mjs exports exclusively createEngine", () => {
	const source = readFileSync(join(CORE, "index.mjs"), "utf8");
	const statements = [...source.matchAll(/^\s*export\b.*$/gm)].map((m) => m[0].trim());
	expect(statements).toEqual(['export { createEngine } from "./engine.mjs";']);
});

test("no core file imports host-omp, host-omp-ui, or @oh-my-pi/*", () => {
	const offenders = [];
	for (const file of sourceFiles(CORE)) {
		for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
			const bad =
				spec.startsWith("@oh-my-pi/") ||
				spec.includes("host-omp") ||
				/(^|\/)host\//.test(spec) ||
				/(^|\/)activation\//.test(spec);
			if (bad) offenders.push(`${file} -> ${spec}`);
		}
	}
	expect(offenders).toEqual([]);
});

test("core never dereferences opaque ctx or host sessionManager", () => {
	const offenders = [];
	for (const file of sourceFiles(CORE)) {
		const code = codeOnly(readFileSync(file, "utf8"));
		if (code.includes("sessionManager")) offenders.push(`${file}: sessionManager`);
		for (const match of code.matchAll(/\bctx\s*[!.?]*\s*\.\s*[a-zA-Z_]/g)) {
			offenders.push(`${file}: ${match[0].trim()}`);
		}
	}
	expect(offenders).toEqual([]);
});

test("HOST_CONTRACT and shapeHost keys match exactly and every key is used", () => {
	const shaped = shapeHost({});
	expect(Object.keys(shaped).sort()).toEqual(Object.keys(HOST_CONTRACT).sort());
	for (const group of Object.keys(HOST_CONTRACT)) {
		expect(Object.keys(shaped[group]).sort()).toEqual([...HOST_CONTRACT[group]].sort());
	}

	const allCode = sourceFiles(CORE)
		.map((file) => codeOnly(readFileSync(file, "utf8")))
		.join("\n");

	const undeclared = [];
	for (const match of allCode.matchAll(/\bhost\.([a-zA-Z_]+)\.([a-zA-Z_]+)/g)) {
		const [, group, key] = match;
		if (!HOST_CONTRACT[group]?.includes(key)) undeclared.push(`host.${group}.${key}`);
	}
	expect(undeclared).toEqual([]);

	for (const group of Object.keys(HOST_CONTRACT)) {
		for (const key of HOST_CONTRACT[group]) {
			expect({ group, key, used: new RegExp(`\\bhost\\.${group}\\.${key}\\b`).test(allCode) }).toEqual({
				group,
				key,
				used: true,
			});
		}
	}
	for (const verb of TICKET_CONTRACT) {
		expect({ verb, used: new RegExp(`\\b${verb}\\b`).test(allCode) }).toEqual({ verb, used: true });
	}
});

test("the public tool catalog exposes only ID-array zero-paraphrase tools with zero free-text mission fields", () => {
	const { tools } = createEngine();
	expect(tools.map(({ name }) => name).sort()).toEqual([
		"todo_ack",
		"todo_cancel",
		"todo_dispatch",
		"todo_resurrect",
		"todo_side",
	]);
	const dispatch = tools.find(({ name }) => name === "todo_dispatch");
	expect(Object.keys(dispatch.parameters.properties).sort()).toEqual(["model", "todos"]);
	const resurrect = tools.find(({ name }) => name === "todo_resurrect");
	expect(Object.keys(resurrect.parameters.properties).sort()).toEqual(["id", "model", "todos"]);
	const ack = tools.find(({ name }) => name === "todo_ack");
	expect(Object.keys(ack.parameters.properties)).toEqual(["todos"]);
});

test("host-omp depends on herdchestra3 via link:.. symlink", () => {
	const hostPkg = JSON.parse(readFileSync(join(HOST, "package.json"), "utf8"));
	expect(hostPkg.dependencies.herdchestra3).toBe("link:..");
	const dep = join(HOST, "node_modules", "herdchestra3");
	if (existsSync(dep)) {
		expect(lstatSync(dep).isSymbolicLink()).toBe(true);
		expect(realpathSync(dep)).toBe(realpathSync(ROOT));
	}
});

test("every published files entry in root and host-omp exists", () => {
	const offenders = [];
	for (const pkgPath of [join(ROOT, "package.json"), join(HOST, "package.json")]) {
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
		for (const entry of pkg.files ?? []) {
			const target = join(dirname(pkgPath), entry.replace(/\/+$/, ""));
			if (!existsSync(target)) offenders.push(`${pkgPath} -> ${entry}`);
		}
	}
	expect(offenders).toEqual([]);
});
