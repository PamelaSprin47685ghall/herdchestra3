// Surface tickets: route one Web TSP event or key sequence into the live
// reactive surface. The routing rules are pure and live in
// `host/fence/watcher.mjs`; here we only bind the current runtime.

import { routeSurfaceEvent } from "../fence/watcher.mjs";
import { MAX_SURFACE_KEYS } from "./policy.mjs";

export function createSurfaceTickets({ getSurfaceRuntime, fail } = {}) {
	const runtime = () => getSurfaceRuntime?.() ?? {};
	return {
		async routeSurfaceEventTicket(event) {
			try {
				return routeSurfaceEvent({ ...runtime(), event });
			} catch (error) {
				return fail("surface-event", error);
			}
		},

		async injectSurfaceKeysTicket({ data } = {}) {
			try {
				if (typeof data !== "string" || !data || data.length > MAX_SURFACE_KEYS) {
					return { ok: false, code: "invalid_keys" };
				}
				return routeSurfaceEvent({ ...runtime(), event: { ev: "keys", data } });
			} catch (error) {
				return fail("surface-keys", error);
			}
		},
	};
}
