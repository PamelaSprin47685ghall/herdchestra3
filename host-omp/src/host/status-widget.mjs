// Event-driven usage & whiteboard status widget above the editor.
import os from "node:os";
import { usageLine, zeroUsage } from "./usage.mjs";

export function formatKanbanStatusLine(snapshot) {
	if (!snapshot?.counts) return "";
	const c = snapshot.counts;
	const parts = [
		`F:${c.factsDone ?? 0}/${c.facts ?? 0}`,
		`Ready:${c.todosReady ?? 0}`,
		`Run:${c.workersRunning ?? 0}`,
		`Done:${c.todosDone ?? 0}`,
		`A:${c.assumptionsOpen ?? 0}`,
	];
	if ((c.todosBlocked ?? 0) > 0) parts.push(`Blk:${c.todosBlocked}`);
	const suffix = snapshot.globalPause ? " [STOPPED]" : snapshot.enginePaused ? " [PAUSED]" : "";
	return `[Todo: ${parts.join(" · ")}]${suffix}`;
}

export function createStatusWidget() {
	let ctx = null;
	let lastLine = null;
	let board = "";
	let usage = { total: zeroUsage(), last: zeroUsage() };

	function repaint() {
		if (!ctx?.ui?.setWidget) return;
		const style = (role, text) => ctx.ui.theme?.fg?.(role, text) ?? text;
		const label = `${os.userInfo().username}@${os.hostname().split(".")[0]}`;
		const name = ctx.sessionManager?.getSessionName?.();
		const match = typeof name === "string" && /^(\S+) ([A-Z0-9]{1,6}): .*$/.exec(name);
		const prefix = match ? `${match[1]} ${match[2]}` : name;
		const spend = usageLine(usage.last, usage.total)
			.split(/(\[¥[^\]\s;]*\])/g)
			.filter(Boolean)
			.map((part) => style(part.startsWith("[¥") ? "accent" : "dim", part))
			.join("");
		const line = [style("accent", label), spend, prefix && style("dim", prefix)]
			.filter(Boolean)
			.join(style("dim", "  ---  "));
		const lines = board ? [line, style("dim", board)] : [line];
		const rendered = lines.join("\n");
		if (rendered === lastLine) return;
		ctx.ui.setWidget("herd", lines, { placement: "aboveEditor" });
		lastLine = rendered;
	}

	return Object.freeze({
		async attach(next) {
			if (next?.hasUI === false || !next?.ui?.setWidget) return;
			if (ctx?.ui !== next.ui) lastLine = null;
			ctx = next;
			repaint();
		},
		update(snapshot) {
			board = formatKanbanStatusLine(snapshot);
			repaint();
		},
		updateUsage(next) {
			usage = { total: next?.total ?? zeroUsage(), last: next?.last ?? zeroUsage() };
			repaint();
		},
		clear() {
			if (ctx?.ui?.setWidget) ctx.ui.setWidget("herd", undefined);
			ctx = null;
			lastLine = null;
		},
	});
}
