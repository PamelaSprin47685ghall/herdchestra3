// In-memory `todo://` virtual filesystem adapter for `read`, `write`, and `edit`.
//
// Zero persistent disk files:
//   - `read` resolves against `station.readUri` (supporting `:line-range` selectors
//     and `offset`/`limit` slicing).
//   - `write` resolves directly against `station.writeUri(path, content, caller)`.
//   - `edit` resolves directly against `station.editUri` in standard `replace` mode;
//     for native `hashline`/`patch`/`magic` modes, materializes a single-call temp
//     buffer in `os.tmpdir()`, runs native `edit`, commits the resulting text via
//     `station.writeUri`, and deletes the temp buffer in `finally`.

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	documentError,
	result,
	todoTargets,
	translateToolPaths,
	unwrapPath,
} from "../domain/tool-document-policy.mjs";
import { shakeCompletedSelfWorkers } from "./shake.mjs";

const LINE_RANGE = "(?:\\d+(?:-\\d*|\\+\\d+)?|-\\d+)";
const LINE_SELECTOR = `${LINE_RANGE}(?:,${LINE_RANGE})*`;
const READ_SELECTOR = new RegExp(`:(?:raw(?::(${LINE_SELECTOR}))?|(${LINE_SELECTOR})(?::raw)?)$`);

function applyLineSelection(text, selectorMatch, offset, limit) {
	const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
	const rangeSpec = selectorMatch?.[1] ?? selectorMatch?.[2] ?? null;
	if (rangeSpec) {
		const picked = [];
		for (const part of rangeSpec.split(",")) {
			if (part.startsWith("-")) {
				const count = Math.max(0, Number(part.slice(1)));
				picked.push(...lines.slice(Math.max(0, lines.length - count)));
			} else if (part.includes("+")) {
				const [startRaw, lenRaw] = part.split("+");
				const start = Math.max(1, Number(startRaw));
				const count = Math.max(0, Number(lenRaw));
				picked.push(...lines.slice(start - 1, start - 1 + count));
			} else if (part.includes("-")) {
				const [startRaw, endRaw] = part.split("-");
				const start = Math.max(1, Number(startRaw));
				const end = endRaw ? Math.min(lines.length, Number(endRaw)) : lines.length;
				if (end >= start) picked.push(...lines.slice(start - 1, end));
			} else {
				const lineNo = Number(part);
				if (lineNo >= 1 && lineNo <= lines.length) picked.push(lines[lineNo - 1]);
			}
		}
		return picked.join("\n");
	}
	if (offset != null || limit != null) {
		const start = Math.max(1, Number(offset ?? 1)) - 1;
		const end = limit == null ? undefined : start + Math.max(0, Number(limit));
		return lines.slice(start, end).join("\n");
	}
	return text;
}

function aliasHashlineResult(out, aliases) {
	if (!out?.content?.some((part) => part.type === "text" && part.text.startsWith("["))) return out;
	return {
		...out,
		content: out.content.map((part) => {
			if (part.type !== "text") return part;
			const text = part.text.replace(/^\[([^\n\]]+?)(#[a-f\d]{4,})?\](?=\n)/gim, (line, file, tag = "") => {
				const uri = aliases.get(file);
				return uri ? `[${uri}${tag}]` : line;
			});
			return text === part.text ? part : { ...part, text };
		}),
	};
}

export async function invokeTodoFile(
	{ engine, subscriberId, sessionKey },
	identity,
	name,
	params,
	invoke,
	mode,
	hostContext = {},
) {
	const station = engine.station;
	const caller = {
		role: identity.role,
		workerId: identity.workerId ?? identity.cardId ?? null,
		epoch: identity.epoch ?? null,
		subscriberId: subscriberId ?? identity.subscriberId ?? null,
		sessionKey: sessionKey ?? identity.workerId ?? identity.role,
	};
	const maybeShake = async (completedSelfWorkers) => {
		if (!Array.isArray(completedSelfWorkers) || completedSelfWorkers.length === 0) return null;
		return shakeCompletedSelfWorkers({
			completedSelfWorkers,
			doneToolCallId: hostContext.toolCallId ?? null,
			snapshot: station.snapshot(),
			ctx: hostContext.ctx ?? null,
			session: hostContext.session ?? null,
			agent: hostContext.session?.agent ?? hostContext.ctx?.agent ?? null,
		});
	};

	if (name === "read") {
		const rawPath = typeof params?.path === "string" ? unwrapPath(params.path).trim() : "";
		const selectorMatch = READ_SELECTOR.exec(rawPath);
		const baseUri = selectorMatch ? rawPath.slice(0, -selectorMatch[0].length) : rawPath;
		const res = station.readUri(baseUri, caller);
		if (!res.ok) return documentError(res.message, res.code);
		const sliced = applyLineSelection(res.text, selectorMatch, params?.offset, params?.limit);
		return result(sliced, {
			kind: "url",
			url: rawPath,
			raw: true,
			displayContent: { text: sliced, startLine: params?.offset ?? 1 },
		});
	}

	if (name === "write") {
		const rawPath = typeof params?.path === "string" ? unwrapPath(params.path).trim() : "";
		const res = station.writeUri(rawPath, params?.content ?? "", caller);
		if (!res.ok) return documentError(res.message, res.code);
		const shaken = await maybeShake(res.completedSelfWorkers);
		return result(res.text, {
			uri: res.uri,
			entityId: res.entityId,
			staged: res.staged,
			newlyReady: res.newlyReady,
			...(shaken && shaken.shakenCount > 0 ? { shaken } : {}),
		});
	}

	if (name === "edit") {
		// Direct in-memory string replacement for standard `replace` mode (`{ path, old_string, new_string }`).
		if (typeof params?.path === "string" && typeof params?.old_string === "string") {
			const rawPath = unwrapPath(params.path).trim();
			const res = station.editUri(
				rawPath,
				{
					oldString: params.old_string,
					newString: params.new_string ?? "",
					replaceAll: Boolean(params.replace_all),
				},
				caller,
			);
			if (!res.ok) return documentError(res.message, res.code);
			const shaken = await maybeShake(res.completedSelfWorkers);
			return result(res.text, {
				uri: res.uri,
				entityId: res.entityId,
				newlyReady: res.newlyReady,
				...(shaken && shaken.shakenCount > 0 ? { shaken } : {}),
			});
		}

		// Native `hashline` / `patch` / `magic` fallback via ephemeral os.tmpdir() buffer.
		const targets = todoTargets("edit", params, mode);
		if (targets.length === 0) {
			return documentError("An explicit todo://<ID>/<field> path is required for edit.");
		}
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "herd3-todo-edit-"));
		try {
			const mapping = new Map();
			const aliases = new Map();
			let index = 0;
			for (const rawUri of targets) {
				const uri = rawUri.trim();
				const readRes = station.readUri(uri, caller);
				if (!readRes.ok) return documentError(readRes.message, readRes.code);
				if (readRes.field === null) {
					return documentError(
						`Whole-entity path "${uri}" is a read-only YAML view; edit a concrete field like ${uri}/value.`,
						"YAML_READ_ONLY",
					);
				}
				const tempFile = path.join(tempRoot, `field-${index++}.txt`);
				await fs.writeFile(tempFile, readRes.text, "utf8");
				mapping.set(rawUri, { uri, tempFile, before: readRes.text });
				aliases.set(tempFile, uri);
			}
			const translated = translateToolPaths("edit", params, (raw) => mapping.get(raw).tempFile, mode);
			const out = await invoke(translated);
			if (out?.isError) return out;

			const completedSelfWorkers = [];
			for (const { uri, tempFile, before } of mapping.values()) {
				const after = await fs.readFile(tempFile, "utf8");
				if (after === before) continue;
				const writeRes = station.writeUri(uri, after, caller);
				if (!writeRes.ok) return documentError(writeRes.message, writeRes.code);
				if (Array.isArray(writeRes.completedSelfWorkers)) {
					completedSelfWorkers.push(...writeRes.completedSelfWorkers);
				}
			}
			await maybeShake(completedSelfWorkers);
			return aliasHashlineResult(out, aliases);
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
		}
	}

	return documentError(`Unsupported todo:// operation "${name}".`);
}
