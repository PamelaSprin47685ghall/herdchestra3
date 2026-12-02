// Initial Skill envelope. The body is opaque after creation.
function section(title, text) {
	return text ? `

# ${title}
${text}` : "";
}

function list(items) {
	return items?.map((item) => `- ${item}`).join("\n");
}

export function renderSkill(item) {
	const body = item.id.startsWith("T-")
		? section("Body", item.body) + section("Scope", list(item.scope))
		: section("Mission", item.mission) + section("Guards", list(item.guards)) + section("Checks", list(item.checks))
			+ section("Scope", list(item.scope)) + section("Notes", item.note);
	return `---
name: ${item.id}
description: ${JSON.stringify(item.title || item.id)}
---${body}
`;
}
