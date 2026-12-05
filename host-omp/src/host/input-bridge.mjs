// Universal user-input -> Fact (`todo://F-xxx`) bridge across ALL OMP modes.
//
// Combines:
//   1. `pi.on("input", ...)` for Interactive TUI and RPC (`prompt` / `steer` / `follow_up`).
//   2. Reference-counted `AgentSession.prototype.{prompt, steer, followUp}` WeakMap
//      patch for Print/Headless CLI, ACP (`acp-agent.ts`), queued yield-shorthand
//      drains, and direct `sendUserMessage` calls.
//
// Minted delta frames are tracked in `mintedFrames` so an input already rewritten
// by `emitInput` is never wrapped a second time when entering `AgentSession`.

import { shouldCaptureAsFact } from "../domain/activation-policy.mjs";
import { record } from "./diagnostics.mjs";

const INPUT_PATCH = Symbol.for("herdchestra3.agent-session-input-patch");

export function installInputBridge({
	pi,
	roleOf,
	captureFactForContext,
	captureFactForSessionManager,
	loadOmp = () => import("@oh-my-pi/pi-coding-agent"),
}) {
	const mintedFrames = new Set();
	let patchRegistration = null;
	let disposed = false;

	function rememberMinted(deltaText) {
		mintedFrames.add(deltaText);
		if (mintedFrames.size > 256) {
			const oldest = mintedFrames.values().next().value;
			mintedFrames.delete(oldest);
		}
	}

	pi.on("input", async (event, ctx) => {
		if (disposed) return undefined;
		if (roleOf(ctx).role !== "steward") return undefined;
		const rawText = typeof event?.text === "string" ? event.text : "";
		if (mintedFrames.has(rawText)) return undefined;
		if (!shouldCaptureAsFact(rawText)) return undefined;
		const deltaText = await captureFactForContext(ctx, rawText);
		if (!deltaText) return undefined;
		rememberMinted(deltaText);
		return { text: deltaText };
	});

	async function ensureSessionPrototypePatch() {
		if (disposed || patchRegistration) return;
		try {
			const mod = pi?.pi?.AgentSession ? pi.pi : await loadOmp();
			const proto = mod?.AgentSession?.prototype;
			if (!proto || typeof proto.prompt !== "function") return;

			let patch = proto[INPUT_PATCH];
			if (!patch) {
				const originals = {
					prompt: proto.prompt,
					steer: typeof proto.steer === "function" ? proto.steer : null,
					followUp: typeof proto.followUp === "function" ? proto.followUp : null,
				};
				const handlers = new Set();

				const wrapMethod = (methodName, originalFn) =>
					async function (text, secondArg, ...rest) {
						let currentText = text;
						const options = methodName === "prompt" ? secondArg : null;
						if (typeof currentText === "string" && handlers.size > 0) {
							for (const intercept of handlers) {
								try {
									const next = await intercept(this.sessionManager, currentText, options);
									if (typeof next === "string") {
										currentText = next;
										break;
									}
								} catch (error) {
									record("input-bridge", error, { methodName });
								}
							}
						}
						return originalFn.call(this, currentText, secondArg, ...rest);
					};

				patch = { originals, handlers };
				Object.defineProperty(proto, INPUT_PATCH, { value: patch, configurable: true });
				proto.prompt = wrapMethod("prompt", originals.prompt);
				if (originals.steer) proto.steer = wrapMethod("steer", originals.steer);
				if (originals.followUp) proto.followUp = wrapMethod("followUp", originals.followUp);
			}

			const interceptor = async (sessionManager, rawText, options) => {
				if (disposed || !sessionManager) return undefined;
				if (mintedFrames.has(rawText)) {
					mintedFrames.delete(rawText);
					return undefined;
				}
				if (!shouldCaptureAsFact(rawText, options)) return undefined;
				const deltaText = await captureFactForSessionManager(sessionManager, rawText);
				if (!deltaText) return undefined;
				return deltaText;
			};

			patch.handlers.add(interceptor);
			patchRegistration = { proto, patch, interceptor };
		} catch (error) {
			// Standalone unit/integration environments without @oh-my-pi/pi-coding-agent installed
			// still exercise `pi.on("input", ...)` directly.
			if (error?.code !== "ERR_MODULE_NOT_FOUND" && !String(error?.message ?? "").includes("Cannot find package")) {
				record("input-bridge", error, { phase: "install" });
			}
		}
	}

	const ready = ensureSessionPrototypePatch();

	return {
		ready,
		consumeMinted(text) {
			mintedFrames.delete(text);
		},
		dispose() {
			disposed = true;
			mintedFrames.clear();
			if (patchRegistration) {
				const { proto, patch, interceptor } = patchRegistration;
				patch.handlers.delete(interceptor);
				if (patch.handlers.size === 0) {
					proto.prompt = patch.originals.prompt;
					if (patch.originals.steer) proto.steer = patch.originals.steer;
					if (patch.originals.followUp) proto.followUp = patch.originals.followUp;
					if (proto[INPUT_PATCH] === patch) delete proto[INPUT_PATCH];
				}
				patchRegistration = null;
			}
		},
	};
}
