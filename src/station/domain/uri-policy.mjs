// URI parser and field-level access control for the `todo://` virtual whiteboard.
//
// Rules:
//   - No directory listing (`todo://`, `todo://index`, trailing `/`) — if you do
//     not know an ID, it is none of your business.
//   - YAML is strictly for rendering (`read("todo://T-001")` and closure push).
//     Writes and edits target concrete field paths (`todo://T-001/value`,
//     `todo://new:slug/key`, `todo://T-001/status`, etc.) with plain text.

import { failure, ok, parseDraftToken, parseEntityId } from "./primitives.mjs";

const FACT_READ_FIELDS = new Set(["value", "status", "uncovered"]);
const TODO_READ_FIELDS = new Set(["key", "value", "depend", "status", "note", "source"]);
const TODO_WRITE_FIELDS = new Set(["key", "value", "depend", "status", "note", "source"]);
const DRAFT_WRITE_FIELDS = new Set(["key", "value", "depend", "note", "source"]);
const ASSUMPTION_READ_FIELDS = new Set(["key", "value", "kind", "from", "status"]);
const ASSUMPTION_WRITE_FIELDS = new Set(["status"]);

export function isTodoUri(value) {
	return typeof value === "string" && value.trimStart().startsWith("todo://");
}

export function parseTodoUri(rawUri) {
	if (!isTodoUri(rawUri)) {
		return failure("INVALID_URI", "Expected a todo:// URI.");
	}
	const trimmed = rawUri.trim();
	const body = trimmed.slice("todo://".length);
	if (!body || body === "/" || body === "index" || body.startsWith("index/")) {
		return failure("LISTING_FORBIDDEN", "Listing todo:// is forbidden; address a known entity ID directly.");
	}
	if (body.endsWith("/")) {
		return failure("LISTING_FORBIDDEN", "Directory paths under todo:// are forbidden; address an entity or field directly.");
	}
	if (/[*?[\]\x00-\x1f\x7f\\]/.test(body)) {
		return failure("INVALID_URI", `Malformed todo:// URI "${trimmed}".`);
	}

	const parts = body.split("/");
	if (parts.length > 2 || parts.some((p) => !p || p === "." || p === "..")) {
		return failure("INVALID_URI", `Expected todo://<ID> or todo://<ID>/<field>, got "${trimmed}".`);
	}

	const [head, field = null] = parts;
	const draft = parseDraftToken(head);
	if (draft) {
		if (!field) {
			return failure("FIELD_REQUIRED", `Draft URI "${trimmed}" requires a field path such as todo://${draft}/key.`);
		}
		if (!DRAFT_WRITE_FIELDS.has(field)) {
			return failure("INVALID_FIELD", `Draft Todo supports fields [${[...DRAFT_WRITE_FIELDS].join(", ")}], got "${field}".`);
		}
		return ok({
			kind: "draft",
			draftKey: draft,
			entityId: null,
			prefix: "T",
			field,
			uri: `todo://${draft}/${field}`,
		});
	}

	const parsed = parseEntityId(head);
	if (!parsed || parsed.prefix === "W") {
		return failure("INVALID_ENTITY", `Unknown or unsupported todo:// entity "${head}" (expected F-xxx, T-xxx, A-xxx, or new:<slug>).`);
	}

	if (field !== null) {
		const allowedRead =
			parsed.prefix === "F"
				? FACT_READ_FIELDS
				: parsed.prefix === "T"
					? TODO_READ_FIELDS
					: ASSUMPTION_READ_FIELDS;
		if (!allowedRead.has(field)) {
			return failure("INVALID_FIELD", `Entity ${parsed.id} has no field "${field}".`);
		}
	}

	return ok({
		kind: "entity",
		draftKey: null,
		entityId: parsed.id,
		prefix: parsed.prefix,
		field,
		uri: field ? `todo://${parsed.id}/${field}` : `todo://${parsed.id}`,
	});
}

export function validateWritePermission(parsedUri, caller, workerAssignedSet = null) {
	const role = caller?.role ?? "external";
	if (role !== "steward" && role !== "worker") {
		return failure("ROLE_FORBIDDEN", `Role "${role}" cannot write todo:// paths.`);
	}
	if (parsedUri.field === null) {
		return failure("YAML_READ_ONLY", `Whole-entity path "${parsedUri.uri}" is a read-only YAML view; write concrete fields like /key, /value, /depend, or /status.`);
	}
	if (parsedUri.kind === "draft") {
		return ok({});
	}
	if (parsedUri.prefix === "F") {
		return failure("FACT_IMMUTABLE", `${parsedUri.entityId} is an immutable user Fact and cannot be modified.`);
	}
	if (parsedUri.prefix === "A") {
		if (role !== "steward" || !ASSUMPTION_WRITE_FIELDS.has(parsedUri.field)) {
			return failure("ROLE_FORBIDDEN", "Only Steward may update Assumption status (todo://A-xxx/status = ack).");
		}
		return ok({});
	}
	// T-xxx
	if (!TODO_WRITE_FIELDS.has(parsedUri.field)) {
		return failure("INVALID_FIELD", `Field "${parsedUri.field}" on ${parsedUri.entityId} is not writable.`);
	}
	if (role === "worker") {
		if (parsedUri.field === "status") {
			return failure("ROLE_FORBIDDEN", "Workers cannot modify Todo status; finish your task with concrete verification evidence so Steward can verify and mark status = done.");
		}
		if (parsedUri.field !== "note") {
			return failure("ROLE_FORBIDDEN", `Workers cannot alter existing Todo contracts (${parsedUri.uri}); create deduced Todos via todo://new:<slug>/... or write /note.`);
		}
		if (workerAssignedSet && !workerAssignedSet.has(parsedUri.entityId)) {
			return failure("ROLE_FORBIDDEN", `Worker may only write /note on its assigned Todos, not ${parsedUri.entityId}.`);
		}
	}
	return ok({});
}

export function applyTextReplacement(currentText, { oldString, newString, replaceAll = false }) {
	const source = String(currentText ?? "");
	if (typeof oldString !== "string" || oldString.length === 0) {
		return failure("INVALID_EDIT", "edit requires a non-empty old_string.");
	}
	if (typeof newString !== "string") {
		return failure("INVALID_EDIT", "edit requires a string new_string.");
	}
	const firstIdx = source.indexOf(oldString);
	if (firstIdx === -1) {
		return failure("EDIT_NOT_FOUND", "old_string was not found in target field.");
	}
	if (!replaceAll) {
		const secondIdx = source.indexOf(oldString, firstIdx + oldString.length);
		if (secondIdx !== -1) {
			return failure("EDIT_NON_UNIQUE", "old_string matched multiple occurrences; pass replace_all: true or include more context.");
		}
		return ok({ text: source.slice(0, firstIdx) + newString + source.slice(firstIdx + oldString.length) });
	}
	return ok({ text: source.split(oldString).join(newString) });
}
