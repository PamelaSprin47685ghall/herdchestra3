// Herdchestra 3 — OMP extension entry point.
//
// Registers a lightweight no-op message renderer so OMP loads the extension
// eagerly at startup (not deferred until first user input), then delegates all
// wiring to the mechanical composition root in `./activation/index.mjs`.

import { wireExtension } from "./activation/index.mjs";

export function activate(pi, env = process.env) {
	if (typeof pi?.registerMessageRenderer === "function") {
		pi.registerMessageRenderer("herd3/noop", () => undefined);
	}
	return wireExtension(pi, env, { loadOmp: () => import("@oh-my-pi/pi-coding-agent") });
}

export default activate;
