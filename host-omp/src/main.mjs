// Herdchestra 3 — OMP extension entry point.
//
// Registers a lightweight no-op message renderer so OMP loads the extension
// eagerly at startup (not deferred until first user input), then delegates all
// wiring to the mechanical composition root in `./activation/index.mjs`.

import * as omp from "@oh-my-pi/pi-coding-agent";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { wireExtension } from "./activation/index.mjs";

export function activate(pi, env = process.env) {
	if (typeof pi?.registerMessageRenderer === "function") {
		pi.registerMessageRenderer("herd3/noop", () => undefined);
	}
	return wireExtension(pi, env, { loadOmp: async () => omp, getMcpManager: () => MCPManager.instance() });
}

export default activate;
