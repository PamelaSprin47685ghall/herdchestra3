// Deterministic, bounded line diffs for model-facing Kanban updates.
const CONTEXT = 3;
const MAX_CELLS = 250000;
const MAX_LINES = 160;
const MAX_CHARS = 12000;

function lines(text) {
	if (!text) return [];
	const parts = text.split("\n");
	if (text.endsWith("\n")) parts.pop();
	return parts.map((value, i) => ({ value, newline: i < parts.length - 1 || text.endsWith("\n") }));
}

function same(a, b) { return a.value === b.value && a.newline === b.newline; }

function range(start, count) {
	return count === 1 ? `${start}` : `${count ? start : start - 1},${count}`;
}

export function formatTextChange(before, after, forceDiff = false) {
	if (before === after) return null;
	if (typeof before !== "string" || typeof after !== "string") return after ?? null;
	if (!forceDiff && !before.includes("\n") && !after.includes("\n") && Math.max(before.length, after.length) <= 160) return after;
	const a = lines(before), b = lines(after);
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && same(a[prefix], b[prefix])) prefix++;
	let suffix = 0;
	while (suffix < a.length - prefix && suffix < b.length - prefix && same(a[a.length - suffix - 1], b[b.length - suffix - 1])) suffix++;
	const n = a.length - prefix - suffix, m = b.length - prefix - suffix;
	const ops = [];
	const add = (kind, line) => ops.push({ kind, line });
	for (let i = 0; i < prefix; i++) add(" ", a[i]);
	if (n * m <= MAX_CELLS) {
		const width = m + 1, dp = new Uint32Array((n + 1) * width);
		for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
			dp[i * width + j] = same(a[prefix + i], b[prefix + j]) ? dp[(i + 1) * width + j + 1] + 1 : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
		}
		let i = 0, j = 0;
		while (i < n || j < m) {
			if (i < n && j < m && same(a[prefix + i], b[prefix + j])) { add(" ", a[prefix + i]); i++; j++; }
			else if (i < n && (j === m || dp[(i + 1) * width + j] >= dp[i * width + j + 1])) add("-", a[prefix + i++]);
			else add("+", b[prefix + j++]);
		}
	} else {
		for (let i = 0; i < n; i++) add("-", a[prefix + i]);
		for (let j = 0; j < m; j++) add("+", b[prefix + j]);
	}
	for (let i = suffix; i > 0; i--) add(" ", a[a.length - i]);
	const positions = [];
	let old = 1, next = 1;
	for (const op of ops) { positions.push([old, next]); if (op.kind !== "+") old++; if (op.kind !== "-") next++; }
	const ranges = [];
	for (let i = 0; i < ops.length; i++) if (ops[i].kind !== " ") {
		const start = Math.max(0, i - CONTEXT), end = Math.min(ops.length, i + CONTEXT + 1);
		const last = ranges[ranges.length - 1];
		if (last && start <= last[1]) last[1] = end;
		else ranges.push([start, end]);
	}
	const out = []; let chars = 0, count = 0, truncated = false;
	const push = (line) => {
		if (count >= MAX_LINES || chars + 1 >= MAX_CHARS) { truncated = true; return false; }
		const available = Math.min(3000, MAX_CHARS - chars - 1);
		if (line.length > available) line = line.slice(0, available) + "… [line truncated]";
		out.push(line); chars += line.length + 1; count++; return true;
	};
	for (const [start, end] of ranges) {
		let oldCount = 0, newCount = 0;
		for (let i = start; i < end; i++) { if (ops[i].kind !== "+") oldCount++; if (ops[i].kind !== "-") newCount++; }
		const [oldStart, newStart] = positions[start];
		if (!push(`@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@`)) break;
		for (let i = start; i < end; i++) {
			const op = ops[i];
			if (!push(op.kind + op.line.value)) break;
			if (!op.line.newline && !push("\\ No newline at end of file")) break;
		}
		if (truncated) break;
	}
	if (truncated) out.push("... [patch truncated; read the card for full text]");
	return out.join("\n");
}

export function formatFileChange(path, before, after) {
	if (before === after) return null;
	let diff;
	if ((before?.length ?? 0) + (after?.length ?? 0) <= 64 * 1024 && typeof before?.bytes !== "number" && typeof after?.bytes !== "number") {
		diff = formatTextChange(before ?? "", after ?? "", true);
	}
	const length = (value) => value?.bytes ?? value?.length ?? 0;
	diff ??= `${before == null ? "Created" : after == null ? "Removed" : "Modified"} (${length(before)} → ${length(after)}); read the file for content.`;
	return { path, diff: diff.length > 1800 ? diff.slice(0, 1800) + "\n… [patch truncated]" : diff };
}
