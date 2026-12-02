// Event-driven native status line; no polling or extra widget row.

import { record } from "./diagnostics.mjs";
import { bindStatusLine } from "./status-line-patch.mjs";
import { usageLine } from "./usage.mjs";

export function formatKanbanStatusLine(snapshot) {
	if (!snapshot?.counts) return "";
	const c = snapshot.counts;
	const parts = [
		`T:${c.triage}`,
		`Todo:${c.todo}`,
		`Run:${c.inProgress}`,
		`Rev:${c.inReview}`,
		`Done:${c.done}`,
	];
	if (c.blocked > 0) parts.push(`Blk:${c.blocked}`);
	const flags = [];
	if (snapshot.globalPause) flags.push("STOPPED");
	else if (snapshot.enginePaused) flags.push("PAUSED");
	const suffix = flags.length > 0 ? ` [${flags.join(" ")}]` : "";
	return `[Kanban: ${parts.join(" · ")}]${suffix}`;
}

export function createStatusWidget({ loadOmp = () => import("@oh-my-pi/pi-coding-agent"), bind = bindStatusLine } = {}) {
	let hostCtx = null;
	let binding = null;
	let generation = 0;
	let lastLine = null;
	let lastSnapshot = null;
	let usage = { total: null, extraTokens: 0 };

	async function attach(ctx) {
		if (!ctx?.hasUI || hostCtx === ctx) return;
		clear();
		hostCtx = ctx;
		const current = generation;
		try {
			const module = await loadOmp();
			if (generation !== current) return;
			binding = bind(ctx.ui, module.InteractiveMode);
			repaint();
		} catch (error) {
			if (generation === current) record("status-line", error);
		}
	}

	function render() {
		const lines = [];
		const board = formatKanbanStatusLine(lastSnapshot);
		if (board) lines.push(board);
		const spend = usage.total ? usageLine(usage.total, usage.extraTokens) : "";
		if (spend) lines.push(spend);
		return lines.join(" · ");
	}

	function repaint() {
		if (!binding) return;
		const line = render();
		if (line === lastLine) return;
		try {
			binding.set(line);
			lastLine = line;
		} catch (error) {
			record("status-widget", error);
		}
	}

	function update(snapshot) {
		lastSnapshot = snapshot;
		repaint();
	}

	/** Usage may arrive from any context (even hasUI:false); it repaints via the attached UI context. */
	function updateUsage(next) {
		usage = { total: next?.total ?? null, extraTokens: next?.extraTokens ?? 0 };
		repaint();
	}

	function clear() {
		generation += 1;
		lastLine = null;
		try {
			binding?.dispose();
		} catch (error) {
			record("status-line", error);
		}
		binding = null;
		hostCtx = null;
	}

	return Object.freeze({ attach, update, updateUsage, clear });
}
