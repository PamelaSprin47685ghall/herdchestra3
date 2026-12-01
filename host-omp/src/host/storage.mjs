// Atomic `.kanban/` disk persistence and JSONL card execution logs.

import { promises as fs } from "node:fs";
import path from "node:path";

const KANBAN_DIR = ".kanban";
const BOARD_FILE = "board.json";
const CARDS_DIR = "cards";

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
	return { root, dir, boardFile, cardsDir };
}

export function createKanbanStorage(cwd) {
	const paths = kanbanPaths(cwd);

	async function loadBoard() {
		try {
			return await fs.readFile(paths.boardFile, "utf8");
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
		await fs.mkdir(paths.dir, { recursive: true });
		const tmpName = `${BOARD_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
		const tmpPath = path.join(paths.dir, tmpName);
		try {
			await fs.writeFile(tmpPath, serialized, "utf8");
			await fs.rename(tmpPath, paths.boardFile);
		} catch (error) {
			try {
				await fs.unlink(tmpPath);
			} catch {
				// Best-effort cleanup of temp file.
			}
			throw error;
		}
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
		saveBoard,
		appendCardLog,
		readCardLog,
	});
}
