// Host shutdown adapter: prefer the host's own shutdown, else signal the
// process. The host's timer is honored when present so a test context can
// control when the signal lands.

export function createShutdownHandler({ ctx, pi, record }) {
	return () => {
		const stop = ctx?.shutdown ?? pi?.shutdown;
		if (typeof stop === "function") {
			try {
				return stop.call(ctx ?? pi);
			} catch (error) {
				record("shutdown", error);
			}
		}
		const exit = () => process.kill(process.pid, "SIGTERM");
		const schedule = typeof ctx?.setTimeout === "function" ? ctx.setTimeout.bind(ctx) : setTimeout;
		schedule(exit, 50);
	};
}
