// Atomic `.kanban/` disk persistence and JSONL card execution logs.

import { constants, promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { ENTITY_ID, skillFrontmatter } from "../domain/tool-document-policy.mjs";

const KANBAN_DIR = ".kanban";
const BOARD_FILE = "board.json";
const CARDS_DIR = "cards";
const ENTITY_NUMERAL = /^([KT])-(\d+)$/;
const OWNER_ID = /^[a-zA-Z0-9-]+$/;
const OWNER_FILE = /^([1-9]\d*)\.owner$/;
const MAX_DIFF_BYTES = 64 * 1024;
const MAX_PROMPT_BYTES = 256 * 1024;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function textFile(file, maxBytes) {
	let handle;
	try {
		handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > maxBytes) return null;
		const bytes = Buffer.allocUnsafe(stat.size + 1);
		const { bytesRead } = await handle.read(bytes);
		if (bytesRead > stat.size) return null;
		const data = bytes.subarray(0, bytesRead);
		if (data.includes(0)) return null;
		try { return { text: textDecoder.decode(data), bytes: data }; } catch { return null; }
	} catch (error) {
		if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw error;
		return null;
	} finally { await handle?.close(); }
}

async function* cardFiles(dir, { exclude = [], prefix = [], remaining = { count: 1024 } } = {}) {
	if (prefix.length >= 32 || remaining.count <= 0) return;
	let entries;
	try { entries = await fs.readdir(dir, { withFileTypes: true }); }
	catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return; throw error; }
	entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
	for (const entry of entries) {
		if (--remaining.count < 0) return;
		if (exclude.includes(entry.name) || /[\\\x00-\x1f\x7f]/.test(entry.name) || /^[a-z]:/i.test(entry.name)) continue;
		const parts = [...prefix, entry.name];
		if (entry.isDirectory()) yield* cardFiles(path.join(dir, entry.name), { prefix: parts, remaining });
		else if (entry.isFile()) yield parts;
	}
}

function isLiveOwner(id) {
	const match = /^(\d+)-[0-9a-f-]{36}$/.exec(id);
	if (!match) return false;
	try {
		process.kill(Number(match[1]), 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

async function writeAtomic(file, serialized) {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
	try {
		await fs.writeFile(tmp, serialized, "utf8");
		await fs.rename(tmp, file);
	} catch (error) {
		await fs.rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}

function safeCardFilename(cardId) {
	const cleaned = String(cardId ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
	if (!cleaned || cleaned === "." || cleaned === "..") {
		throw new Error(`Invalid cardId for log file: ${String(cardId)}`);
	}
	return `${cleaned}.log`;
}

export function kanbanPaths(cwd) {
	const root = path.resolve(cwd);
	const dir = path.join(root, KANBAN_DIR);
	const boardFile = path.join(dir, BOARD_FILE);
	const cardsDir = path.join(dir, CARDS_DIR);
	return { root, dir, boardFile, cardsDir, peersDir: path.join(dir, "peers") };
}

// Walk every component, including dangling links and ancestors of missing files.
// Scoped roots are structurally owned: a link at a boundary cannot redirect it.
async function containedPath(root, anchors, parts) {
	const canonical = await fs.realpath(root);
	const limit = path.join(canonical, ...anchors);
	let current = canonical;
	for (const part of [...anchors, ...parts]) {
		const next = path.join(current, part);
		let stats;
		try { stats = await fs.lstat(next); } catch (error) { if (error.code !== "ENOENT") throw error; }
		if (stats?.isSymbolicLink()) {
			const target = await fs.realpath(next);
			if (!next.startsWith(limit + path.sep) || !target.startsWith(limit + path.sep)) throw new Error("Symlink leaves the Kanban file namespace.");
			current = target;
		} else current = next;
	}
	return current;
}

export async function fileSnapshot(file) {
	let handle;
	try {
		handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
		const stat = await handle.stat();
		if (!stat.isFile()) return null;
		if (stat.size > MAX_DIFF_BYTES) {
			const hash = createHash("sha256");
			for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
			return `bytes:${stat.size}:${hash.digest("hex")}`;
		}
		return await handle.readFile();
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	} finally {
		await handle?.close();
	}
}

export function createKanbanStorage(cwd, ownerId = null, reportPeerError = () => {}) {
	const paths = kanbanPaths(cwd);
	if (ownerId && !OWNER_ID.test(ownerId)) throw new Error("Invalid Kanban owner ID.");
	const peerFile = ownerId ? path.join(paths.peersDir, `${ownerId}.json`) : null;
	let peerWrites = Promise.resolve();
	let publishing = Boolean(peerFile);
	let ownerRoot;
	const materialized = new Set();

	async function claimDocsRoot() {
		if (!ownerId) return paths.dir;
		await fs.mkdir(paths.peersDir, { recursive: true });
		// Claim using a hard link with a complete owner record. Sequence slots
		// avoid unlink/recreate races when two processes reclaim a dead owner.
		const records = (await fs.readdir(paths.peersDir)).map((file) => Number(OWNER_FILE.exec(file)?.[1] ?? 0));
		const seq = records.reduce((latest, slot) => Math.max(latest, slot), 0);
		const readOwner = (slot) => fs.readFile(path.join(paths.peersDir, `${slot}.owner`), "utf8");
		const previous = seq ? await readOwner(seq) : null;
		if (previous === ownerId) return paths.dir;
		if (previous && isLiveOwner(previous)) return path.join(paths.dir, "owners", ownerId);
		const candidate = path.join(paths.peersDir, `${ownerId}.claim`);
		await fs.writeFile(candidate, ownerId);
		try {
			try {
				await fs.link(candidate, path.join(paths.peersDir, `${seq + 1}.owner`));
				return paths.dir;
			} catch (error) {
				if (error.code !== "EEXIST") throw error;
				return path.join(paths.dir, "owners", ownerId);
			}
		} finally {
			await fs.rm(candidate, { force: true });
		}
	}

	function docsRoot() {
		return ownerRoot ??= claimDocsRoot();
	}

	async function resolveFile({ entity, owner, parts = [], scope }) {
		const root = owner ? (await loadPeer(owner))?.docsRoot : await docsRoot();
		if (!root) throw new Error("Peer board not found.");
		const anchors = path.relative(paths.root, root).split(path.sep);
		if (entity) anchors.push(entity.startsWith("K-") ? "cards" : "triage", entity);
		else anchors.push("files");
		return scope ? containedPath(paths.root, [...anchors, scope], parts.slice(1)) : containedPath(paths.root, anchors, parts);
	}

	async function prepareSkill(entity, document, read = true) {
		if (!ENTITY_ID.test(entity)) throw new Error(`Invalid Skill entity: ${entity}`);
		const file = await resolveFile({ entity, parts: ["SKILL.md"] });
		try {
			const stat = await fs.stat(file);
			if (!stat.isFile()) throw new Error(`Cannot materialize ${entity}: SKILL.md is not a regular file.`);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
			await fs.mkdir(path.dirname(file), { recursive: true });
			const tmp = `${file}.${crypto.randomUUID()}.tmp`;
			try {
				await fs.writeFile(tmp, document, { flag: "wx", flush: true });
				try { await fs.link(tmp, file); } catch (error) { if (error.code !== "EEXIST") throw error; }
				const dir = await fs.open(path.dirname(file), "r");
				try { await dir.sync(); } finally { await dir.close(); }
			} finally {
				await fs.rm(tmp, { force: true });
			}
		}
		materialized.add(entity);
		if (!read) return;
		return fs.readFile(file, "utf8").catch((error) => {
			if (error.code !== "ENOENT") reportPeerError(error);
			return null;
		});
	}

	async function readSharedFiles(entity) {
		const dir = await resolveFile({ entity });
		const files = [];
		let remaining = MAX_PROMPT_BYTES;
		for await (const parts of cardFiles(dir, { exclude: ["devops", "qa"] })) {
			const file = await resolveFile({ entity, parts });
			const data = await textFile(file, Math.min(remaining, MAX_DIFF_BYTES));
			const relPath = parts.join("/");
			if (data) {
				remaining -= data.bytes.length;
				files.push({ path: relPath, text: data.text, hash: createHash("sha256").update(data.bytes).digest("hex") });
			} else files.push({ path: relPath });
		}
		return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	}

	async function readDeliverable(entity, scope) {
		const parts = [scope, "SKILL.md"];
		const dir = await resolveFile({ entity, parts: [scope], scope });
		const file = await resolveFile({ entity, parts, scope });
		const data = await textFile(file, Infinity);
		const siblings = [];
		for await (const parts of cardFiles(dir, { exclude: ["SKILL.md"] })) siblings.push(parts.join("/"));
		return { text: data?.text ?? null, siblings: siblings.sort() };
	}

	async function skillSummary(entity, owner, fallback, scope) {
		try {
			if (!ENTITY_ID.test(entity)) return fallback || entity;
			const file = await resolveFile({ entity, owner, parts: scope ? [scope, "SKILL.md"] : ["SKILL.md"], scope });
			const fd = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
			try {
				if (!(await fd.stat()).isFile()) return scope ? null : fallback || entity;
				const bytes = Buffer.allocUnsafe(8192);
				const { bytesRead } = await fd.read(bytes);
				const { description, name } = skillFrontmatter(bytes.toString("utf8", 0, bytesRead));
				return scope ? description ?? "" : description || fallback || name || entity;
			} finally { await fd.close(); }
		} catch { return scope ? null : fallback || entity; }
	}

	async function loadPeer(id) {
		if (id === ownerId || !OWNER_ID.test(id) || !isLiveOwner(id)) return null;
		try {
			const board = JSON.parse(await fs.readFile(path.join(paths.peersDir, `${id}.json`), "utf8"));
			const allowed = board?.docsRoot === paths.dir || board?.docsRoot === path.join(paths.dir, "owners", id);
			return allowed && board.version === 1 && Array.isArray(board.cards) && Array.isArray(board.triage) ? board : null;
		} catch (error) {
			if (error.code !== "ENOENT") reportPeerError(error);
			return null;
		}
	}

	async function peers() {
		let entries;
		try {
			entries = await fs.readdir(paths.peersDir);
		} catch (error) {
			if (error.code !== "ENOENT") reportPeerError(error);
			return [];
		}
		const boards = await Promise.all(entries.filter((name) => name.endsWith(".json")).sort().map(async (name) => {
			const id = name.slice(0, -5);
			const board = await loadPeer(id);
			return board && { id, board };
		}));
		return boards.filter(Boolean);
	}

	function publishPeer(serialized) {
		if (publishing) peerWrites = peerWrites.then(async () => {
			const board = JSON.parse(serialized);
			board.docsRoot = await docsRoot();
			await writeAtomic(peerFile, JSON.stringify(board));
		}).catch(reportPeerError);
		return peerWrites;
	}

	async function closePeer() {
		if (!publishing) return;
		publishing = false;
		await peerWrites;
		await fs.rm(peerFile, { force: true }).catch(reportPeerError);
		if (ownerRoot && await ownerRoot === paths.dir) {
			const slots = (await fs.readdir(paths.peersDir)).map((file) => Number(OWNER_FILE.exec(file)?.[1] ?? 0));
			const latest = path.join(paths.peersDir, `${Math.max(...slots)}.owner`);
			// Keep the sequence number, but mark it released (owners can share a PID).
			if (await fs.readFile(latest, "utf8") === ownerId) await writeAtomic(latest, "released");
		}
	}

	async function loadBoard() {
		try {
			if (await docsRoot() !== paths.dir) return null;
			const raw = await fs.readFile(paths.boardFile, "utf8");
			if (!peerFile) return raw;
			let board;
			try { board = JSON.parse(raw); } catch { return raw; }
			if (!Array.isArray(board?.cards)) return board;
			for (const card of board.cards) if (card && typeof card === "object" && card.ownerId) card.ownerId = ownerId;
			return board;
		} catch (error) {
			if (error && error.code === "ENOENT") return null;
			throw error;
		}
	}

	/**
	 * Highest `K-xxx`/`T-xxx` numerals observable on disk: entity document
	 * directories, execution logs, quarantined board bytes, and the live board
	 * itself. Numbering must never regress below any of them, because consumed
	 * triage vanishes from `board.json` and archived cards can vanish from the
	 * serialized arrays entirely while their documents still occupy the id.
	 */
	async function scanNumberingFloor() {
		const floor = { card: 0, triage: 0 };
		const note = (name) => {
			const match = ENTITY_NUMERAL.exec(typeof name === "string" ? name : "");
			if (!match) return;
			const value = Number(match[2]);
			if (match[1] === "K") floor.card = Math.max(floor.card, value);
			else floor.triage = Math.max(floor.triage, value);
		};
		const scanDir = async (dir, { stripSuffix = "" } = {}) => {
			let entries;
			try { entries = await fs.readdir(dir); }
			catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return; throw error; }
			for (const entry of entries) {
				note(stripSuffix && entry.endsWith(stripSuffix) ? entry.slice(0, -stripSuffix.length) : entry);
			}
		};
		// Scan THIS owner's document root. In peer mode a foreign owner's entities
		// deliberately share numerals (namespaces are isolated); only a root that
		// this owner would actually write into can collide with its numbering.
		const root = await docsRoot();
		await scanDir(path.join(root, CARDS_DIR), { stripSuffix: ".log" });
		await scanDir(path.join(root, "triage"));
		// Quarantined/archived board bytes at the shared root only inform an owner
		// that actually owns the shared root; a namespaced peer must not inherit
		// foreign numbering.
		if (root === paths.dir) {
			let siblings;
			try { siblings = await fs.readdir(paths.dir); }
			catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) siblings = []; else throw error; }
			for (const name of siblings) {
				if (!name.startsWith(`${BOARD_FILE}.`)) continue;
				try {
					const parsed = JSON.parse(await fs.readFile(path.join(paths.dir, name), "utf8"));
					if (Number.isInteger(parsed?.nextCardSeq)) floor.card = Math.max(floor.card, parsed.nextCardSeq - 1);
					if (Number.isInteger(parsed?.nextTriageSeq)) floor.triage = Math.max(floor.triage, parsed.nextTriageSeq - 1);
					for (const card of Array.isArray(parsed?.cards) ? parsed.cards : []) note(card?.id);
					for (const item of Array.isArray(parsed?.triage) ? parsed.triage : []) note(item?.id);
				} catch { /* Unreadable quarantine bytes contribute nothing. */ }
			}
		}
		return floor;
	}

	/**
	 * Move an unreadable `board.json` aside as `board.json.corrupt-<timestamp>`
	 * (with a numeric suffix on collision) so the next `saveBoard` cannot destroy
	 * the forensic copy. Returns the quarantine path, or null if nothing to move.
	 */
	async function quarantineBoard(now = Date.now()) {
		for (let attempt = 0; attempt < 1000; attempt += 1) {
			const suffix = attempt === 0 ? "" : `-${attempt}`;
			const target = `${paths.boardFile}.corrupt-${now}${suffix}`;
			try {
				await fs.stat(target);
				continue;
			} catch (error) {
				if (!error || error.code !== "ENOENT") throw error;
			}
			try {
				await fs.rename(paths.boardFile, target);
			} catch (error) {
				if (error && error.code === "ENOENT") return null;
				throw error;
			}
			return target;
		}
		throw new Error("Could not find a free quarantine filename for board.json.");
	}

	async function saveBoard(serialized, { renderSkill } = {}) {
		const root = await docsRoot();
		if (renderSkill) {
			const board = JSON.parse(serialized);
			for (const item of [...board.cards, ...board.triage]) {
				if (materialized.has(item.id)) continue;
				try { await prepareSkill(item.id, renderSkill(item), false); }
				catch (error) { reportPeerError(error); }
			}
		}
		await Promise.all([root === paths.dir && writeAtomic(paths.boardFile, serialized), publishPeer(serialized)]);
	}

	async function appendCardLog(cardId, entry) {
		await fs.mkdir(paths.cardsDir, { recursive: true });
		const file = path.join(paths.cardsDir, safeCardFilename(cardId));
		const line = `${JSON.stringify({ t: Date.now(), ...(entry && typeof entry === "object" ? entry : { text: String(entry ?? "") }) })}\n`;
		await fs.appendFile(file, line, "utf8");
	}

	async function readCardLog(cardId, { tailLines = 200 } = {}) {
		const file = path.join(paths.cardsDir, safeCardFilename(cardId));
		try {
			const raw = await fs.readFile(file, "utf8");
			const lines = raw.split(/\r?\n/).filter(Boolean);
			const slice = tailLines > 0 && lines.length > tailLines ? lines.slice(-tailLines) : lines;
			return slice.map((line) => {
				try {
					return JSON.parse(line);
				} catch {
					return { t: 0, type: "raw", text: line };
				}
			});
		} catch (error) {
			if (error && error.code === "ENOENT") return [];
			throw error;
		}
	}

	return Object.freeze({
		paths,
		loadBoard,
		scanNumberingFloor,
		quarantineBoard,
		loadPeer,
		peers,
		resolveFile,
		prepareSkill,
		skillSummary,
		readDeliverable,
		readSharedFiles,
		publishPeer,
		closePeer,
		saveBoard,
		appendCardLog,
		readCardLog,
	});
}
