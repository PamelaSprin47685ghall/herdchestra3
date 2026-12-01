// Ratchets for the station's ticket boundary: no detached ticket promise, no
// discarded ticket call, and no ticket writing station fields directly.

import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const at = (...parts) => join(ROOT, ...parts);

const STATION_PATHS = [
	at("src", "station"),
	at("host-omp-ui", "src", "station"),
	at("host-omp-ui", "src", "manager", "station.mjs"),
];
const WIRING_PATHS = [
	at("src", "engine.mjs"),
	at("host-omp", "src", "activation"),
	at("host-omp-ui", "src", "activation"),
];
const TICKET_PATHS = [
	at("src", "tickets"),
	at("host-omp-ui", "src", "host", "tickets"),
	at("host-omp-ui", "src", "manager", "tickets"),
];

export function sourceFiles(path) {
	if (!existsSync(path)) return [];
	if (statSync(path).isFile()) return path.endsWith(".mjs") ? [path] : [];
	const out = [];
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		out.push(...sourceFiles(join(path, entry.name)));
	}
	return out;
}

const CONTINUES = /(=>|[=,([]|\|\||&&|\?|:)$/;

function startsStatement(lines, index) {
	for (let before = index - 1; before >= 0; before -= 1) {
		const previous = lines[before].trim();
		if (!previous || previous.startsWith("//") || previous.startsWith("*")) continue;
		return !CONTINUES.test(previous);
	}
	return true;
}

// Stations hold the capability object as `this.#tickets` (or `this.tickets`).
const TICKET_CALL = String.raw`this\.#?tickets\.[A-Za-z_$][\w$]*\s*\(`;

export function voidStationTicket(lines, index) {
	return new RegExp(String.raw`\bvoid\s+${TICKET_CALL}`).test(lines[index]);
}

// Ticket calls are sync wrappers that swallow internally; a station may only
// fire them as plain statements, never wait on, chain, return, or bind them.
export function consumedTicketResult(lines, index) {
	const line = lines[index];
	if (new RegExp(String.raw`\bawait\s+${TICKET_CALL}`).test(line)) return true;
	if (new RegExp(String.raw`\b(?:return|yield)\s+${TICKET_CALL}`).test(line)) return true;
	if (new RegExp(String.raw`[^=!<>]=\s*${TICKET_CALL}`).test(line)) return true;
	// Same-line chain or multi-line chain detected via forward scan
	if (new RegExp(String.raw`${TICKET_CALL}`).test(line)) {
		return chainsCatch(lines, index) || chainsThenable(lines, index);
	}
	// Continuation line starting with .then/.catch/.finally (legacy path)
	return new RegExp(String.raw`^\s*\.(?:then|catch|finally)\s*\(`).test(line) && !startsStatement(lines, index);
}

/** True when the statement opening at `index` carries a `.then(` or `.finally(` before it ends. */
function chainsThenable(lines, index) {
	let depth = 0;
	for (let at = index; at < lines.length; at += 1) {
		if (/\.(?:then|finally)\s*\(/.test(lines[at])) return true;
		for (const ch of lines[at]) {
			if ("([{".includes(ch)) depth += 1;
			else if (")]}".includes(ch)) depth -= 1;
		}
		if (depth <= 0 && /;\s*$/.test(lines[at])) return false;
	}
	return false;
}

/** True when the statement opening at `index` carries a `.catch(` before it ends. */
function chainsCatch(lines, index) {
	let depth = 0;
	for (let at = index; at < lines.length; at += 1) {
		if (/\.catch\s*\(/.test(lines[at])) return true;
		for (const ch of lines[at]) {
			if ("([{".includes(ch)) depth += 1;
			else if (")]}".includes(ch)) depth -= 1;
		}
		if (depth <= 0 && /;\s*$/.test(lines[at])) return false;
	}
	return false;
}

export function discardedWiringTicket(lines, index) {
	// Allow optional chaining and optional calls: void tickets?.foo?.(x);
	if (/\bvoid\s+[A-Za-z_$][\w$]*[\w$?.]*\s*\(/.test(lines[index])) return !chainsCatch(lines, index);
	// Ticket call, possibly optional-chained: tickets?.fooTicket?.(x) OR tickets.fooTicket(x);
	if (!/^\s*(?:await\s+)?[A-Za-z_$][\w$.?]*Ticket[\w$?.]*\s*\(/.test(lines[index])) return false;
	if (/^\s*await\b/.test(lines[index])) return false;
	if (/\.catch\s*\(/.test(lines[index])) return false;
	return startsStatement(lines, index) && !chainsCatch(lines, index);
}

export function stationFieldWrite(lines, index) {
	return /\bstation\.[A-Za-z_$][\w$]*\s*=(?!=)/.test(lines[index]);
}

function scan(paths, predicate) {
	const files = paths.flatMap(sourceFiles);
	expect(files.length).toBeGreaterThan(0);
	const offenders = [];
	for (const file of files) {
		const lines = readFileSync(file, "utf8").split("\n");
		for (let index = 0; index < lines.length; index += 1) {
			if (predicate(lines, index)) offenders.push(`${file}:${index + 1}: ${lines[index].trim()}`);
		}
	}
	return offenders;
}

test("ticket directories are all covered", () => {
	for (const dir of TICKET_PATHS) expect(sourceFiles(dir).length).toBeGreaterThan(0);
});

test("no station detaches a ticket with a bare void", () => {
	expect(scan(STATION_PATHS, voidStationTicket)).toEqual([]);
});

test("no station awaits, binds, returns, or chains a ticket call", () => {
	expect(scan(STATION_PATHS, consumedTicketResult)).toEqual([]);
});

test("no wiring drops a ticket promise or a voided call", () => {
	expect(scan(WIRING_PATHS, discardedWiringTicket)).toEqual([]);
});

test("no ticket writes a station field directly", () => {
	expect(scan(TICKET_PATHS, stationFieldWrite)).toEqual([]);
});

test("the scanners catch each banned pattern", () => {
	const one = (text) => text.split("\n");
	expect(voidStationTicket(one("\tvoid this.#tickets.persist(x);"), 0)).toBe(true);
	expect(voidStationTicket(one("\tvoid this.tickets.persist(x);"), 0)).toBe(true);
	expect(voidStationTicket(one("\tthis.#tickets.persist(x);"), 0)).toBe(false);
	expect(consumedTicketResult(one("await this.#tickets.runStage(x);"), 0)).toBe(true);
	expect(consumedTicketResult(one("return this.tickets.runStage(x);"), 0)).toBe(true);
	expect(consumedTicketResult(one("const p = this.#tickets.runStage(x);"), 0)).toBe(true);
	expect(consumedTicketResult(one("this.#tickets.runStage(x).catch(f);"), 0)).toBe(true);
	expect(consumedTicketResult(one("this.#tickets.runStage(x);"), 0)).toBe(false);
	expect(discardedWiringTicket(one("a();\nwakeStewardTicket(x)\n\t.then(f)\n\t.catch(g);"), 1)).toBe(false);
	expect(discardedWiringTicket(one("a();\nwakeStewardTicket(x)\n\t.then(f);"), 1)).toBe(true);
	expect(discardedWiringTicket(one("a();\nwakeStewardTicket(x);"), 1)).toBe(true);
	expect(discardedWiringTicket(one("void wakeStewardTicket(x);"), 0)).toBe(true);
	expect(discardedWiringTicket(one("void run(x).then(() => {\n}).catch(f);"), 0)).toBe(false);
	expect(discardedWiringTicket(one("a();\nwakeStewardTicket(x).catch(f);"), 1)).toBe(false);
	expect(stationFieldWrite(one("station.lastError = e;"), 0)).toBe(true);
	expect(stationFieldWrite(one("if (station.mode === 'a') {}"), 0)).toBe(false);
});

test("T-021: multi-line station chains and optional-chaining wiring", () => {
	const one = (text) => text.split("\n");
	// Multi-line station ticket chain
	expect(consumedTicketResult(one("this.#tickets.runStage(x)\n\t.catch(f);"), 0)).toBe(true);
	expect(consumedTicketResult(one("this.#tickets.runStage(x)\n\t.then(f);"), 0)).toBe(true);
	expect(consumedTicketResult(one("this.#tickets.runStage(x)\n\t.finally(f);"), 0)).toBe(true);
	expect(consumedTicketResult(one("this.#tickets.runStage(x);"), 0)).toBe(false);
	// Optional-chained wiring ticket (no .catch → discarded)
	expect(discardedWiringTicket(one("tickets?.fooTicket?.(x);"), 0)).toBe(true);
	expect(discardedWiringTicket(one("tickets?.fooTicket?.(x).catch(f);"), 0)).toBe(false);
	expect(discardedWiringTicket(one("await tickets?.fooTicket?.(x);"), 0)).toBe(false);
	// Plain-dot wiring ticket (no .catch → discarded)
	expect(discardedWiringTicket(one("tickets.fooTicket(x);"), 0)).toBe(true);
	expect(discardedWiringTicket(one("detach(tickets.fooTicket(x), fail);"), 0)).toBe(false);
});
