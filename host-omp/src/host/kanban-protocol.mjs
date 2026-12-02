// Kanban virtual-document execution ticket: the only async half of the protocol.
import { documentError, KANBAN_INDEX, KANBAN_PEER, result } from "../domain/tool-document-policy.mjs";

export async function executeDocument({ engine, storage, subscriberId }, role, name, uri, params) {
	let out;
	if (name === "read") {
		const options = { subscriberId, offset: params.offset ?? undefined, limit: params.limit ?? undefined };
		const peer = KANBAN_PEER.exec(uri);
		if (peer) {
			const peerBoard = await storage.loadPeer(peer[1]);
			if (!peerBoard) return documentError("Peer board not found.", "NOT_FOUND");
			out = engine.readKanban(`kanban://${peer[2]}`, { ...options, peerBoard });
		} else {
			if (KANBAN_INDEX.test(uri)) options.peerLines = await storage.peerLines();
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
			if (name === "edit") details.diff = `@@ -3 +3 @@\n-@board ${out.previousRevision ?? out.revision - 1}\n+@board ${out.revision}`;
			else details.touchesNoFiles = true;
			if (out.requeued) return result(`${out.id} updated (board r${out.revision}) and requeued for DevOps with the revised contract.`, { ...details, requeued: true });
			return result(`${out.id} updated (board r${out.revision}).`, details);
		}
	}
	return documentError(out.message, out.code);
}
