// Steward wake ticket: coalesces rapid side-triage bursts, claims the
// unpresented batch synchronously from BoardStation, and wakes Steward via
// `host.steward.wake`. Catch-all boundary prevents unhandled rejections.

import { renderSkill } from "../station/domain/kanban-document.mjs";

function sleep(ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

export function createWakeStewardTicket({ host, getStation, coalesceMs = 50 }) {
	const delay = typeof coalesceMs === "number" && coalesceMs > 0 ? Math.trunc(coalesceMs) : 0;

	async function executeWake({ wakeEpoch, nudge = false }) {
		let claimedIds = [];
		try {
			if (delay > 0) await sleep(delay);
			const station = getStation();
			const claimed = station.claimWakeBatch(wakeEpoch, { nudge });
			if (!claimed?.ok || !claimed.claimed || !claimed.prompt) return;
			claimedIds = claimed.itemIds ?? [];
			await Promise.all(claimed.items.map(async (item) => {
				try { await host.storage.prepareSkill(item.id, renderSkill(item), false); }
				catch (error) { host.report.record("materialize-skill", error, { id: item.id }); }
			}));
			const outcome = await host.steward.wake(claimed.prompt, {
				wakeEpoch,
				itemIds: claimedIds,
				nudge,
			});
			if (outcome && outcome.ok === false) {
				station.reconcileWakeFailure(wakeEpoch, claimedIds);
				host.report.record("wake-steward", outcome.error ?? "wake refused", { wakeEpoch });
			}
		} catch (error) {
			host.report.record("wake-steward", error, { wakeEpoch });
			try {
				getStation().reconcileWakeFailure(wakeEpoch, claimedIds);
			} catch (reconcileError) {
				host.report.record("wake-steward-reconcile", reconcileError, { wakeEpoch });
			}
		}
	}

	return function wakeSteward(plan) {
		void executeWake(plan).catch((error) => {
			host.report.record("wake-steward-fatal", error, { wakeEpoch: plan?.wakeEpoch });
		});
	};
}
