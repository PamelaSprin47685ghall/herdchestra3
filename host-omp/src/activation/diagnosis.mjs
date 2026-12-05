// Host-seam diagnosis: make a missing OMP seam loud, once per session.

import { record } from "../host/diagnostics.mjs";

export function probeHostSeams(pi, hasRunner) {
	const missing = [];
	if (typeof pi?.getAllTools !== "function") missing.push("pi.getAllTools (live tool inventory)");
	if (typeof pi?.setActiveTools !== "function") missing.push("pi.setActiveTools (role tool gate)");
	if (typeof pi?.registerTool !== "function") missing.push("pi.registerTool (Todo actions)");
	if (typeof pi?.sendUserMessage !== "function") missing.push("pi.sendUserMessage (steward wake)");
	if (!hasRunner) missing.push("runSubprocess (task execution)");
	return missing;
}

export function wireHostDiagnosis(pi, { hasRunner, roleOf }) {
	const announced = new WeakSet();
	const fallbackKey = {};
	pi.on("session_start", async (_event, ctx) => {
		if (roleOf(ctx).role !== "steward") return;
		const key =
			ctx?.sessionManager && typeof ctx.sessionManager === "object"
				? ctx.sessionManager
				: ctx && typeof ctx === "object"
					? ctx
					: fallbackKey;
		if (announced.has(key)) return;
		announced.add(key);
		let runner = false;
		try {
			runner = Boolean(await hasRunner());
		} catch {
			runner = false;
		}
		const missing = probeHostSeams(pi, runner);
		if (missing.length === 0) return;
		const text = `Herdchestra 3: host seam missing — ${missing.join(", ")}; related features are degraded.`;
		record("host-seam", new Error(text), { missing });
		try {
			ctx?.ui?.notify?.(text, "error");
		} catch {
			// Headless contexts have no notice surface.
		}
	});
}
