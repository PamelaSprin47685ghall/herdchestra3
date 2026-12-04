// Exercise the native status-line binding through the same seam as OMP.
export class StatusMode {
	constructor() {
		const base = { leftSegments: ["model", "path"], rightSegments: ["cost"], showHookStatus: true };
		this.lines = new Map();
		this.statusLine = {
			settings: () => this.preview ?? base,
			previewSettings: (next) => { this.preview = next; },
			setHookStatus: (key, line) => {
				if (line === undefined) this.lines.delete(key);
				else this.lines.set(key, line);
			},
		};
		this.ui = {
			getToolsExpanded: () => this.toolOutputExpanded,
			setWidget: (key, lines) => { if (lines) this.lines.set(key, lines.join("\n")); else this.lines.delete(key); },
		};
	}

	get toolOutputExpanded() { return false; }
}

export const loadOmp = async () => ({ InteractiveMode: StatusMode });
