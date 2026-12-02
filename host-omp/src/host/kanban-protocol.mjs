// The protocol borrows the host's read/edit/write names, not its filesystem.
import { extractInputPaths } from "./write-serialization.mjs";

const DOCUMENT_TOOLS = new Set(["read", "edit", "write"]);
const INDEX = /^kanban:\/\/(?:index)?$/;
const PEER = /^kanban:\/\/peer:([a-zA-Z0-9-]+)\/(.*)$/;
const REVISE = "Kanban documents are read-only for your role. Use kanban_propose to request a revision.";

export function virtualPath(name, params) {
	if (!DOCUMENT_TOOLS.has(name)) return undefined;
	const direct = typeof params?.path === "string" ? params.path.trim() : "";
	if (direct.startsWith("kanban://")) return direct;
	if (direct.startsWith("[kanban://")) return /^\[(kanban:\/\/[^\r\n]+)#[\da-f]{4}\]$/i.exec(direct)?.[1];
	if (name === "edit" && typeof params?.input === "string") {
		return extractInputPaths(params.input)?.find((target) => target.startsWith("kanban://"));
	}
	return undefined;
}

export function documentDenial(role, name, uri) {
	if (!DOCUMENT_TOOLS.has(name)) return undefined;
	if (role === "steward" && !uri) return `Steward ${name} accepts kanban:// virtual board documents only, never local files.`;
	if (uri && name !== "read") {
		if (role !== "steward") return REVISE;
		if (uri.startsWith("kanban://peer:")) return "Peer board documents are read-only.";
	}
	return undefined;
}

export function documentDescription(role, name) {
	if (!DOCUMENT_TOOLS.has(name)) return undefined;
	if (role !== "steward") {
		return name === "read"
			? "Also accepts read-only kanban:// virtual board documents. Reading a local-board card subscribes you to its changes."
			: `${name === "edit" ? "Edit" : "Write"} local files only. ${REVISE}`;
	}
	if (name === "read") return "Read kanban:// virtual board documents only, never local files. Use kanban:// for the index, kanban://K-001 or kanban://T-001 for detail, and #mission or #body for a section. Peer documents listed in the index are read-only.";
	if (name === "edit") return "Edit kanban:// virtual card documents only, never local files. Replace exactly one occurrence of oldText with newText. Use kanban://K-001#mission to target a section.";
	return "Write kanban:// virtual card documents only, never local files. Replace a whole card document, preserving its metadata and lifecycle fields. Read it first.";
}

export function documentParameters(role, name, original) {
	const path = {
		type: "string",
		description: role === "steward"
			? `kanban:// virtual ${name === "read" ? "board document" : "local-board card"} only; no local files.`
			: name === "read" ? "Local path, internal URI, URL, or read-only kanban:// document." : "Local file path; kanban:// is read-only.",
	};
	if (role === "steward") {
		const properties = { path };
		const required = ["path"];
		if (name === "read") {
			properties.offset = { type: "integer", minimum: 1, description: "First line, default 1." };
			properties.limit = { type: "integer", minimum: 1, description: "Maximum lines to read." };
		} else {
			properties.baseRevision = { type: "integer", minimum: 0, description: "Optional board revision from the last read." };
			if (name === "edit") {
				properties.oldText = { type: "string", description: "Nonempty text that occurs exactly once." };
				properties.newText = { type: "string", description: "Replacement text." };
				required.push("oldText", "newText");
			} else {
				properties.content = { type: "string", description: "Entire card document." };
				required.push("content");
			}
		}
		return { type: "object", additionalProperties: false, properties, required };
	}
	const schema = original?.toJsonSchema?.() ?? original;
	if (!schema?.properties?.path) return original;
	return { ...schema, properties: { ...schema.properties, path: { ...schema.properties.path, description: path.description } } };
}

function result(text, details, isError = false) {
	return { content: [{ type: "text", text }], details, ...(isError ? { isError } : {}) };
}

export function documentError(message, code = "ROLE_FORBIDDEN") {
	return result(message, { code }, true);
}

export async function executeDocument({ engine, storage, subscriberId }, role, name, uri, params) {
	let out;
	if (name === "read") {
		const options = { subscriberId, offset: params.offset ?? undefined, limit: params.limit ?? undefined };
		const peer = PEER.exec(uri);
		if (peer) {
			const peerBoard = await storage.loadPeer(peer[1]);
			if (!peerBoard) return documentError("Peer board not found.", "NOT_FOUND");
			out = engine.readKanban(`kanban://${peer[2]}`, { ...options, peerBoard });
		} else {
			if (INDEX.test(uri)) options.peerLines = await storage.peerLines();
			out = engine.readKanban(uri, options);
		}
		if (out.ok) {
			return result(out.content, {
				kind: "url", url: uri, raw: true,
				displayContent: { text: out.content, startLine: options.offset ?? 1 },
				revision: out.revision,
			});
		}
	} else {
		const options = { role, subscriberId, baseRevision: params.baseRevision ?? undefined };
		out = name === "edit"
			? engine.editKanban(uri, { ...options, oldText: params.oldText, newText: params.newText })
			: engine.writeKanban(uri, params.content, options);
		if (out.ok) {
			const details = { id: out.id, revision: out.revision };
			// The native edit presenter treats an empty diff as “no changes”.
			// Show only the changed revision marker, not the submitted card text.
			if (name === "edit") details.diff = `@@ -3 +3 @@\n-@board ${out.revision - 1}\n+@board ${out.revision}`;
			else details.touchesNoFiles = true;
			return result(`${out.id} updated (board r${out.revision}).`, details);
		}
	}
	return documentError(out.message, out.code);
}
