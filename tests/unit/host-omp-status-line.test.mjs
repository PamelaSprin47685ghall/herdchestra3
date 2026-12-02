import { describe, expect, test } from "bun:test";
import { bindStatusLine } from "../../host-omp/src/host/status-line-patch.mjs";
import { createStatusWidget } from "../../host-omp/src/host/status-widget.mjs";
import { reset, snapshot } from "../../host-omp/src/host/diagnostics.mjs";

class Mode {
	constructor() {
		const base = { leftSegments: ["model", "path"], rightSegments: ["context", "cost"], showHookStatus: true };
		this.values = [];
		this.statusLine = {
			settings: () => this.current ?? base,
			previewSettings: (next) => { this.current = next ?? base; },
			setHookStatus: (_key, value) => this.values.push(value),
		};
	}
	get toolOutputExpanded() { return false; }
}
function context(mode) {
	return { hasUI: true, ui: { getToolsExpanded: () => mode.toolOutputExpanded, setWidget() { throw new Error("widget called"); } } };
}

describe("native status replacement", () => {
	test("preserves native segments, isolates sessions, and restores settings", () => {
		const a = new Mode();
		const b = new Mode();
		const first = bindStatusLine(context(a).ui, Mode);
		const second = bindStatusLine(context(b).ui, Mode);
		first.set("Kanban: Todo:1 · Tokens: 1k $0.1 cached");
		expect(a.current.leftSegments).toEqual(["model", "path", "status"]);
		expect(a.current.rightSegments).toEqual(["context"]);
		expect(a.current.showHookStatus).toBe(false);
		expect(b.values).toEqual([]);
		first.dispose();
		expect(a.values.at(-1)).toBeUndefined();
		expect(a.current.rightSegments).toEqual(["context", "cost"]);
		expect(b.current.showHookStatus).toBe(false);
		second.dispose();
	});

	test("repeated attach is idempotent and shutdown restores", async () => {
		const mode = new Mode();
		const ctx = context(mode);
		const widget = createStatusWidget({ loadOmp: async () => ({ InteractiveMode: Mode }) });
		await widget.attach(ctx);
		await widget.attach(ctx);
		widget.update({ counts: { triage: 0, todo: 1, inProgress: 0, inReview: 0, done: 0, blocked: 0 } });
		expect(mode.values.filter(Boolean)).toHaveLength(1);
		widget.clear();
		expect(mode.values.at(-1)).toBeUndefined();
		expect(mode.current.showHookStatus).toBe(true);
	});

	test("missing seam records diagnostic without calling widget", async () => {
		reset();
		const widget = createStatusWidget({ loadOmp: async () => ({}) });
		await widget.attach(context(new Mode()));
		widget.updateUsage({ total: { input: 10 } });
		expect(snapshot().at(-1).message).toContain("status-line capture seam unavailable");
		widget.clear();
	});
});
