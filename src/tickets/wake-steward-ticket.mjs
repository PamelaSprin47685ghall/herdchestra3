// Steward wake ticket: coalesces rapid Assumption / Ready-Frontier bursts,
// claims unpresented signals from TodoStation, and wakes Steward via host.

function sleep(ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

export function createWakeStewardTicket({ host, getStation, coalesceMs = 50 }) {
	const delay = typeof coalesceMs === "number" && coalesceMs > 0 ? Math.trunc(coalesceMs) : 0;

	async function executeWake({ wakeEpoch, nudge = false }) {
		let claimed = null;
		try {
			if (delay > 0) await sleep(delay);
			const station = getStation();
			const batch = station.claimWakeBatch(wakeEpoch, { nudge });
			if (!batch?.ok || !batch.claimed || !batch.prompt) return;
			claimed = {
				assumptionIds: batch.assumptionIds ?? [],
				frontierIds: batch.frontierIds ?? [],
			};
			const outcome = await host.steward.wake(batch.prompt, {
				wakeEpoch,
				assumptionIds: claimed.assumptionIds,
				frontierIds: claimed.frontierIds,
				nudge,
			});
			if (outcome && outcome.ok === false) {
				station.reconcileWakeFailure(wakeEpoch, claimed);
				host.report.record("wake-steward", outcome.error ?? "wake refused", { wakeEpoch });
			}
		} catch (error) {
			host.report.record("wake-steward", error, { wakeEpoch });
			try {
				getStation().reconcileWakeFailure(wakeEpoch, claimed ?? {});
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
