export function createHostEffects(host) {
	return {
		syncRunHold(active) {
			try { host.runHold.sync(Boolean(active)); }
			catch (error) { host.report.record("run-hold", error); }
		},
		publishBoard(snapshot) {
			try { host.ui.publishBoard(snapshot); }
			catch (error) { host.report.record("publish-board", error); }
		},
	};
}
