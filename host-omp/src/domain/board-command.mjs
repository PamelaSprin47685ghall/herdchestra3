/** Pure decisions for commands arriving over the optional UI event bridge. */
export function boardCommandDecision(command) {
	if (!command || typeof command !== "object") return null;
	const targetId = command.workerId ?? command.cardId ?? command.id ?? null;
	switch (command.action) {
		case "pause":
			return { method: "onPauseToggle", args: ["soft", command.reason ?? "Paused from Web UI."] };
		case "resume":
			return { method: "onPauseToggle", args: ["resume"] };
		case "stop":
			return { method: "onPauseToggle", args: ["hard", command.reason ?? "Stopped from Web UI."] };
		case "cancel":
			return targetId
				? { method: "executeCancel", args: [{ id: targetId, reason: command.reason ?? "Cancelled from Web UI." }] }
				: null;
		case "snapshot":
			return { method: "snapshot", args: [] };
		default:
			return null;
	}
}
