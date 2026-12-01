// Single-line event-driven TUI status widget for Herdchestra 3.
// Zero polling: repaints only when BoardStation emits a changed snapshot or
// usage changes, and skips the host call when the rendered line is identical.

import { record } from "./diagnostics.mjs";
import { usageLine } from "./usage.mjs";

const WIDGET_KEY = "herd3-kanban";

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

export function createStatusWidget() {
	let hostCtx = null;
	let lastLine = null;
	let lastSnapshot = null;
	let usage = { total: null, extraTokens: 0 };

	function attach(ctx) {
		if (ctx?.hasUI && typeof ctx?.ui?.setWidget === "function") {
			hostCtx = ctx;
		}
	}

	function render() {
		const lines = [];
		const board = formatKanbanStatusLine(lastSnapshot);
		if (board) lines.push(board);
		const spend = usage.total ? usageLine(usage.total, usage.extraTokens) : "";
		if (spend) lines.push(spend);
		return lines;
	}

	function repaint() {
		if (!hostCtx?.ui || typeof hostCtx.ui.setWidget !== "function") return;
		const lines = render();
		const key = lines.join("\n");
		if (key === lastLine) return;
		try {
			hostCtx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined);
			lastLine = key;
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
		lastLine = null;
		try {
			hostCtx?.ui?.setWidget?.(WIDGET_KEY, undefined);
		} catch {
			// Ignore teardown errors.
		}
		hostCtx = null;
	}

	return Object.freeze({ attach, update, updateUsage, clear });
}
