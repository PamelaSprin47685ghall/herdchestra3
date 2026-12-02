import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export async function readDevOpsChronicle(sessionFile, prior) {
	let source;
	try { source = await readFile(sessionFile, "utf8"); }
	catch (error) { if (error.code === "ENOENT") return null; throw error; }

	const entries = new Map();
	let latestMessage;
	let activeLeafId;
	let sessionId;
	for (const line of source.split("\n")) {
		if (!line.trim()) continue;
		let entry;
		try { entry = JSON.parse(line); }
		catch (error) { if (error instanceof SyntaxError) continue; throw error; }
		if (entry?.type === "session") sessionId = entry.id;
		if (typeof entry?.activeLeafId === "string") activeLeafId = entry.activeLeafId;
		if (typeof entry?.id !== "string" || entry.type === "session" || entries.has(entry.id)) continue;
		// Every ancestor must precede its child. Do not select disconnected entries.
		if (entry.parentId != null && !entries.has(entry.parentId)) continue;
		entries.set(entry.id, { entry, line });
		if (entry.type === "message" && typeof entry.message?.role === "string") latestMessage = entry.id;
	}

	const lineage = [];
	for (let id = activeLeafId ?? latestMessage; entries.has(id); ) {
		const node = entries.get(id);
		lineage.push(node);
		id = node.entry.parentId;
	}
	if (!lineage.length) return null;

	const messages = [];
	const digest = createHash("sha256").update(JSON.stringify(sessionId ?? null));
	let after = null;
	for (let index = lineage.length - 1; index >= 0; index -= 1) {
		const { entry, line } = lineage[index];
		digest.update("\n").update(line);
		if (entry.type === "message" && entry.message?.role === "assistant") messages.push(entry.message);
		if (prior?.sessionFile === sessionFile && prior.lastEntryId === entry.id && prior.messageCount === messages.length && prior.prefixHash === digest.copy().digest("hex")) after = messages.length;
	}
	return { messages, after, cursor: { sessionFile, lastEntryId: lineage[0].entry.id, messageCount: messages.length, prefixHash: digest.digest("hex") } };
}
