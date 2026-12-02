// Atomic `.kanban/` disk persistence and JSONL card execution logs.

import { promises as fs } from "node:fs";
import path from "node:path";

const KANBAN_DIR = ".kanban";
const BOARD_FILE = "board.json";
const CARDS_DIR = "cards";
const OWNER_ID = /^[a-zA-Z0-9-]+$/;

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

export function createKanbanStorage(cwd, ownerId = null, reportPeerError = () => {}) {
	const paths = kanbanPaths(cwd);
	const peerFile = ownerId ? path.join(paths.peersDir, `${ownerId}.json`) : null;
	let peerWrites = Promise.resolve();
	let publishing = Boolean(peerFile);

	async function loadPeer(id) {
		if (id === ownerId || !OWNER_ID.test(id) || !isLiveOwner(id)) return null;
		try {
			const board = JSON.parse(await fs.readFile(path.join(paths.peersDir, `${id}.json`), "utf8"));
			return board?.version === 1 && Array.isArray(board.cards) && Array.isArray(board.triage) ? board : null;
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

	async function peerLines() {
		const lines = [];
		for (const { id, board } of await peers()) {
			if (!lines.length) lines.push("## Peer cards (read-only)");
			for (const card of board.cards) lines.push(`kanban://peer:${id}/${card.id} ${card.column} — ${card.title}`);
		}
		return lines;
	}

	function publishPeer(serialized) {
		if (publishing) peerWrites = peerWrites.then(() => writeAtomic(peerFile, serialized)).catch(reportPeerError);
		return peerWrites;
	}

	async function closePeer() {
		if (!publishing) return;
		publishing = false;
		await peerWrites;
		await fs.rm(peerFile, { force: true }).catch(reportPeerError);
	}

	async function loadBoard() {
		try {
			const raw = await fs.readFile(paths.boardFile, "utf8");
			if (!peerFile) return raw;
			// With multiple live owners board.json is only a shared UI projection.
			// Don't recover another process's running work as if it were abandoned.
			if ((await peers()).length) return null;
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

	async function saveBoard(serialized) {
		await Promise.all([writeAtomic(paths.boardFile, serialized), publishPeer(serialized)]);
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
		quarantineBoard,
		loadPeer,
		peerLines,
		publishPeer,
		closePeer,
		saveBoard,
		appendCardLog,
		readCardLog,
	});
}
