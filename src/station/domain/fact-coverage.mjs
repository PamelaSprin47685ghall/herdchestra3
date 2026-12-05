// Mechanical verbatim character coverage & lifecycle status for user Facts (F-xxx).
//
// Invariant:
//   Every non-whitespace character (/\S/) of a user Fact `F-xxx` MUST be covered
//   at least once by the exact substring `key` of a root Todo (`T-xxx`, kind === "root")
//   sourced from `F-xxx`. Until 100% covered, `F-xxx` stays `open` and Steward may
//   not close out decomposition silently. Once 100% covered and all Todos in `F-xxx`'s
//   forward deduction cone are `done`, `F-xxx` transitions automatically to `done`.

const NON_WS_RE = /\S/;

/**
 * Mark all exact substring occurrences of `needle` inside `haystack` into `mask`.
 * Returns true if at least one occurrence matched.
 */
export function markSubstringOccurrences(haystack, needle, mask) {
	if (typeof haystack !== "string" || typeof needle !== "string" || needle.length === 0) return false;
	let matched = false;
	let from = 0;
	while (from <= haystack.length - needle.length) {
		const idx = haystack.indexOf(needle, from);
		if (idx === -1) break;
		matched = true;
		mask.fill(1, idx, idx + needle.length);
		from = idx + 1;
	}
	return matched;
}

function extractUncoveredSnippets(raw, mask, maxSnippets = 6) {
	const snippets = [];
	let i = 0;
	while (i < raw.length && snippets.length < maxSnippets) {
		while (i < raw.length && (mask[i] === 1 || !NON_WS_RE.test(raw[i]))) i += 1;
		if (i >= raw.length) break;
		let end = i + 1;
		let lastNonWs = i;
		while (end < raw.length && mask[end] === 0) {
			if (NON_WS_RE.test(raw[end])) lastNonWs = end;
			end += 1;
		}
		const slice = raw.slice(i, lastNonWs + 1);
		snippets.push(slice.length > 80 ? `${slice.slice(0, 79)}…` : slice);
		i = end;
	}
	return snippets;
}

/**
 * Forward deduction cone of `factId`: root Todos covering `factId` plus any
 * derived Todo reachable forward via `key` (justification) or `dependAll` edges.
 */
function forwardTodoCone(factId, rootTodoIds, todos) {
	const cone = new Set(rootTodoIds);
	const frontier = [factId, ...rootTodoIds];
	const visitedRefs = new Set(frontier);
	while (frontier.length > 0) {
		const current = frontier.shift();
		for (const todo of todos) {
			if (cone.has(todo.id)) continue;
			const citesKey = Array.isArray(todo.key) && todo.key.includes(current);
			const citesDep = Array.isArray(todo.dependAll) && todo.dependAll.includes(current);
			if (citesKey || citesDep) {
				cone.add(todo.id);
				if (!visitedRefs.has(todo.id)) {
					visitedRefs.add(todo.id);
					frontier.push(todo.id);
				}
			}
		}
	}
	return cone;
}

export function computeFactCoverage(fact, todos = []) {
	const raw = typeof fact?.value === "string" ? fact.value : "";
	const mask = new Uint8Array(raw.length);
	const coveringTodoIds = [];

	for (const todo of todos) {
		if (todo?.kind !== "root" || todo.sourceFactId !== fact.id) continue;
		if (typeof todo.key !== "string" || todo.key.length === 0) continue;
		if (markSubstringOccurrences(raw, todo.key, mask)) {
			coveringTodoIds.push(todo.id);
		}
	}

	let totalNonWs = 0;
	let coveredNonWs = 0;
	for (let i = 0; i < raw.length; i += 1) {
		if (!NON_WS_RE.test(raw[i])) continue;
		totalNonWs += 1;
		if (mask[i] === 1) coveredNonWs += 1;
	}

	const covered = coveredNonWs === totalNonWs;
	const coverageRatio = totalNonWs === 0 ? 1 : coveredNonWs / totalNonWs;
	const uncoveredSnippets = covered ? [] : extractUncoveredSnippets(raw, mask);

	let status = "open";
	if (covered) {
		const cone = forwardTodoCone(fact.id, coveringTodoIds, todos);
		const todoById = new Map(todos.map((t) => [t.id, t]));
		const allConeDone =
			(totalNonWs === 0 || coveringTodoIds.length > 0) &&
			[...cone].every((id) => todoById.get(id)?.status === "done");
		status = allConeDone ? "done" : "covered";
	}

	return {
		factId: fact.id,
		status,
		covered,
		totalNonWs,
		coveredNonWs,
		coverageRatio,
		coveringTodoIds,
		uncoveredSnippets,
	};
}

export function computeAllFactCoverages(facts = [], todos = []) {
	const map = new Map();
	for (const fact of facts) {
		map.set(fact.id, computeFactCoverage(fact, todos));
	}
	return map;
}
