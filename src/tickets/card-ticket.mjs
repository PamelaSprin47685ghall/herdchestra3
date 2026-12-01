// Stage ticket: the ONLY place `host.task.run` is awaited.
//
// Fire-and-forget coroutine with an unconditional catch-all boundary. Never
// writes station fields directly; reconciles raw results back via
// `station.reconcileStage(cardId, epoch, stage, rawResult)`.

const CARD_TIMEOUT = "CARD_TIMEOUT";
const TIMEOUT_SENTINEL = Symbol("card-timeout");

export function createCardTicket({ host, getStation }) {
	async function executeStage(spec) {
		let rawResult;
		let timedOut = false;
		let timer = null;
		let controller = null;
		const timeoutMs = spec.timeoutMs;
		let runSpec = spec;
		if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
			// Stage-local controller: honours the station's signal and adds the wall-clock limit.
			controller = new AbortController();
			const upstream = spec.signal;
			if (upstream?.aborted) controller.abort(upstream.reason);
			else upstream?.addEventListener("abort", () => controller.abort(upstream.reason), { once: true });
			runSpec = { ...spec, signal: controller.signal };
		}
		let timeoutPromise = null;
		if (controller) {
			timeoutPromise = new Promise((resolve) => {
				timer = setTimeout(() => {
					timedOut = true;
					const marker = new Error(CARD_TIMEOUT);
					marker.code = CARD_TIMEOUT;
					controller.abort(marker);
					resolve(null);
				}, timeoutMs);
			});
		}
		try {
			const run = Promise.resolve(
				host.task.run({
					...runSpec,
					onLog(entry) {
						Promise.resolve()
							.then(() => host.storage.appendCardLog(spec.cardId, entry))
							.catch((error) => host.report.record("card-log", error, { cardId: spec.cardId }));
					},
				}),
			);
			// A host that ignores the signal must not hold the concurrency slot forever.
			rawResult = timeoutPromise ? await Promise.race([run, timeoutPromise.then(() => TIMEOUT_SENTINEL)]) : await run;
			if (rawResult === TIMEOUT_SENTINEL) {
				run.catch(() => {});
				rawResult = { ok: false, aborted: true, text: "" };
			}
		} catch (error) {
			host.report.record("card-ticket", error, {
				cardId: spec.cardId,
				stage: spec.stage,
				epoch: spec.epoch,
			});
			rawResult = {
				ok: false,
				aborted: runSpec.signal?.aborted === true,
				text: "",
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			if (timer) clearTimeout(timer);
		}
		if (timedOut) {
			rawResult = { ...(rawResult ?? {}), ok: false, aborted: true, timedOut: true, timeoutMs, code: CARD_TIMEOUT };
		}
		try {
			getStation().reconcileStage(
				spec.cardId,
				spec.epoch,
				spec.stage,
				rawResult ?? { ok: false, error: "Task runner returned empty result." },
			);
		} catch (error) {
			host.report.record("reconcile-stage", error, {
				cardId: spec.cardId,
				stage: spec.stage,
				epoch: spec.epoch,
			});
		}
	}

	return function runStage(spec) {
		void executeStage(spec).catch((error) => {
			host.report.record("card-ticket-fatal", error, { cardId: spec?.cardId });
		});
	};
}
