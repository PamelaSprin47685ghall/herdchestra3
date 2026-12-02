// Apply the DevOps goal gate before the engine can mutate the card.
export function goalToolDescription(tool) {
	return tool.name === "kanban_finish"
		? `${tool.description} DevOps must first complete its goal with goal({ op: "complete" }); if genuinely blocked, drop the goal with goal({ op: "drop" }) before yielding.`
		: tool.description;
}

export async function goalFinishError(name, identity) {
	if (name !== "kanban_finish" || identity.role !== "devops" || !identity.beforeFinish) return undefined;
	const message = await identity.beforeFinish();
	if (!message) return undefined;
	return { content: [{ type: "text", text: message }], details: { code: "GOAL_NOT_ENDED" }, isError: true };
}
