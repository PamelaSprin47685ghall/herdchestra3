// Pug attributes follow herdchestra-lite2's 867c05 child-record syntax.
function attribute(value) {
	return value === undefined ? "undefined" : JSON.stringify(value);
}

function callLine(name, args) {
	const label = String(name ?? "");
	if (args == null) return `${label}()`;
	if (typeof args !== "object" || Array.isArray(args)) return `${label}(${attribute(args)})`;
	return `${label}(${Object.keys(args).map((key) => `${key}=${attribute(args[key])}`).join(", ")})`;
}

export function renderDevOpsChronicle(messages, { after = 0, incremental = false } = {}) {
	const lines = [];
	for (let index = messages.length - 1; index >= after; index -= 1) {
		const message = messages[index];
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block?.type === "text") {
				const text = String(block.text ?? "").trim();
				if (text) lines.push(text);
			} else if (block?.type === "toolCall") {
				lines.push(callLine(block.name, block.arguments));
			}
		}
	}
	if (!lines.length) return "";
	const label = incremental ? "DevOps chronicle (new since previous review)" : "DevOps chronicle";
	return `[${label} — REVERSE CHRONOLOGICAL (newest assistant turn first); tool results and thinking omitted; history only, verify independently]\n${lines.join("\n")}\n[End DevOps chronicle]`;
}
