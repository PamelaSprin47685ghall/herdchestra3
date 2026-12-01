// Boundary ratchet for independent host-omp-ui plugin.

import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { SERVER_FRAMES } from "../../host-omp-ui/src/station/domain/protocol-codec.mjs";

const ROOT = join(import.meta.dir, "..", "..");
const CORE = join(ROOT, "src");
const HOST = join(ROOT, "host-omp");
const UI = join(ROOT, "host-omp-ui");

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
		const target = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sourceFiles(target));
		else if (entry.name.endsWith(".mjs")) out.push(target);
	}
	return out;
}

function importSpecifiers(source) {
	const specs = [];
	for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) specs.push(match[1]);
	for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.push(match[1]);
	return specs;
}

function resolvesIntoCore(file, specifier) {
	if (!specifier.startsWith(".")) return false;
	const target = resolve(dirname(file), specifier);
	return target === CORE || target.startsWith(`${CORE}/`);
}

test("host-omp-ui is an independent omp extension package", () => {
	const pkgPath = join(UI, "package.json");
	expect(existsSync(pkgPath)).toBe(true);
	const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
	expect(pkg.name).toBe("herdchestra3-host-omp-ui");
	expect(pkg.omp?.extensions).toEqual(["./src/main.mjs"]);
	expect(pkg.pi?.extensions).toEqual(["./src/main.mjs"]);
	expect(existsSync(join(UI, pkg.omp.extensions[0]))).toBe(true);
});

test("host-omp and host-omp-ui never import each other or escape into core", () => {
	const offenders = [];
	for (const file of sourceFiles(join(HOST, "src"))) {
		for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
			if (spec.includes("host-omp-ui")) offenders.push(`${file} -> ${spec}`);
		}
	}
	for (const file of sourceFiles(join(UI, "src"))) {
		for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
			const namesHost =
				spec === "herdchestra3-host-omp" ||
				spec.startsWith("herdchestra3-host-omp/") ||
				/(^|\/)host-omp(\/|$)/.test(spec);
			if (namesHost || resolvesIntoCore(file, spec)) {
				offenders.push(`${file} -> ${spec}`);
			}
		}
	}
	expect(offenders).toEqual([]);
});

test("UI stations are strictly synchronous and never import host/ modules", () => {
	const stationFiles = [
		...sourceFiles(join(UI, "src", "station")),
		join(UI, "src", "manager", "station.mjs"),
	];
	for (const file of stationFiles) {
		const source = readFileSync(file, "utf8");
		const code = codeOnly(source);
		expect({ file, async: /\basync\b/.test(code) }).toEqual({ file, async: false });
		expect({ file, await: /\bawait\b/.test(code) }).toEqual({ file, await: false });
		for (const spec of importSpecifiers(source)) {
			expect({ file, hostImport: /(^|\/)\.\.\/(?:\.\.\/)*host\//.test(spec) }).toEqual({
				file,
				hostImport: false,
			});
		}
	}
});

test("every SERVER_FRAMES entry and direct frame has a case in web protocol reducers", () => {
	const storeSrc = readFileSync(join(UI, "web", "src", "protocol", "store.ts"), "utf8");
	const framesSrc = readFileSync(join(UI, "web", "src", "protocol", "reducers", "frames.ts"), "utf8");
	const combined = `${storeSrc}\n${framesSrc}`;
	const required = [
		...SERVER_FRAMES,
		"command.pending",
		"command.result",
		"history.page",
		"client.error",
		"kanban.card_log",
	];
	for (const frameName of required) {
		expect({ frameName, handled: combined.includes(`case "${frameName}":`) }).toEqual({
			frameName,
			handled: true,
		});
	}
});

test("activation tickets detach swallows rejections", async () => {
	const mod = await import(join(UI, "src", "activation", "tickets.mjs"));
	expect(typeof mod.detach).toBe("function");
	await mod.detach(Promise.reject(new Error("swallowed")));
});
