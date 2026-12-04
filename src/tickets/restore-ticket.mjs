import { renderSkill } from "../station/domain/kanban-document.mjs";

export function createRestoreTicket({ host, station }) {
	return async function restoreFromDisk() {
		// Decoupled fault tolerance: each IO leg settles independently so a
		// failure in one never destroys the other's result. A missing/corrupt
		// board.json can still be reconciled against the disk floor, and a good
		// board.json still restores even when the floor scan fails.
		const [boardSettled, floorSettled] = await Promise.allSettled([
			host.storage.loadBoard(),
			host.storage.scanNumberingFloor(),
		]);
		if (boardSettled.status === "rejected") {
			host.report.record("restore", boardSettled.reason, { phase: "loadBoard" });
		}
		if (floorSettled.status === "rejected") {
			host.report.record("restore", floorSettled.reason, { phase: "scanNumberingFloor" });
		}
		// When neither leg produced anything the station must own its initial
		// empty state — injecting a floor here without board bytes would be a
		// silent clobber on a transient IO hiccup. The failure must NOT mark
		// hydration complete (the activation layer keys on `restored`/`ok`).
		if (boardSettled.status === "rejected" && floorSettled.status === "rejected") {
			return {
				ok: false,
				code: "RESTORE_ERROR",
				message: `Restore IO failed: ${boardSettled.reason instanceof Error ? boardSettled.reason.message : String(boardSettled.reason)}`,
				restored: false,
			};
		}
		const diskFloor = floorSettled.status === "fulfilled" ? floorSettled.value : null;
		if (boardSettled.status === "rejected") {
			// No board bytes, but the disk floor survived: hydration genuinely
			// completes with an empty board raised to the high-water counters.
			const result = station.reconcileRestore(null, { diskFloor });
			if (!result.ok) host.report.record("restore", new Error(result.message), { code: result.code });
			return result;
		}
		try {
			const result = station.reconcileRestore(boardSettled.value, { diskFloor });
			if (!result.ok) host.report.record("restore", new Error(result.message), { code: result.code });
			if (result.restored) {
				const { cards, triage } = station.snapshot();
				await Promise.all([...cards, ...triage].map((item) => host.storage.prepareSkill(item.id, renderSkill(item))));
			}
			return result;
		} catch (error) {
			host.report.record("restore", error);
			return { ok: false, code: "RESTORE_ERROR", message: error instanceof Error ? error.message : String(error), restored: false };
		}
	};
}
