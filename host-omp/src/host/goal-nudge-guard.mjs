// Suppresses OMP's root-session goal continuation nudge while external Workers or wakes are active.

const PATCH = Symbol.for("herdchestra3.goal-nudge-guard");

export function shouldSuppressGoalNudge(snapshot) {
	if (!snapshot) return false;
	if (snapshot.runningCount > 0) return true;
	if (snapshot.enginePaused || snapshot.globalPause) return false;
	const c = snapshot.counts ?? {};
	const hasSubagentWorker = Array.isArray(snapshot.workers)
		? snapshot.workers.some(
				(w) =>
					(w.status === "queued" || w.status === "running") &&
					!w.self &&
					String(w.model ?? "").trim().toLowerCase() !== "self",
			)
		: Boolean(c.workersQueued || c.workersRunning);
	return Boolean(
		hasSubagentWorker ||
			snapshot.steward?.state === "WAKING" ||
			snapshot.assumptions?.some((item) => !item.presented),
	);
}

export async function createGoalNudgeGuard({ ctx, station, report, load = () => import("@oh-my-pi/pi-coding-agent") }) {
	let runtime;
	let originalRuntimeMethod;
	let ownRuntimeMethod;
	let wrappedRuntimeMethod;
	let active = true;
	let registration;
	try {
		if (ctx.session?.goalRuntime) {
			attach(ctx.session.goalRuntime);
		} else {
			const { AgentSession, GoalRuntime } = await load();
			const proto = AgentSession?.prototype;
			if (!ctx.sessionManager || typeof proto?.getGoalModeState !== "function" || typeof GoalRuntime?.prototype?.buildContinuationPrompt !== "function") {
				throw new Error("OMP goal runtime seam unavailable");
			}
			let patch = proto[PATCH];
			if (!patch) {
				const original = proto.getGoalModeState;
				patch = { original, registrations: new WeakMap(), count: 0 };
				patch.wrapper = function (...args) {
					const bind = patch.registrations.get(this.sessionManager);
					if (bind && this.goalRuntime instanceof GoalRuntime) {
						try {
							bind(this.goalRuntime);
						} catch (error) {
							report("goal-nudge-guard", error);
						}
					}
					return original.apply(this, args);
				};
				Object.defineProperty(proto, PATCH, { value: patch, configurable: true });
				proto.getGoalModeState = patch.wrapper;
			}
			if (patch.registrations.has(ctx.sessionManager)) throw new Error("OMP goal guard already registered for session");
			patch.registrations.set(ctx.sessionManager, attach);
			patch.count++;
			registration = { proto, patch, manager: ctx.sessionManager };
		}
	} catch (error) {
		report("goal-nudge-guard", error);
	}
	function attach(next) {
		if (!active || runtime === next) return;
		if (runtime) restoreRuntime();
		if (typeof next?.buildContinuationPrompt !== "function") throw new Error("OMP goal continuation seam unavailable");
		runtime = next;
		ownRuntimeMethod = Object.getOwnPropertyDescriptor(next, "buildContinuationPrompt");
		originalRuntimeMethod = next.buildContinuationPrompt;
		wrappedRuntimeMethod = function (...args) {
			return active && shouldSuppressGoalNudge(station.snapshot()) ? undefined : originalRuntimeMethod.apply(this, args);
		};
		next.buildContinuationPrompt = wrappedRuntimeMethod;
	}
	function restoreRuntime() {
		if (runtime && runtime.buildContinuationPrompt === wrappedRuntimeMethod) {
			if (ownRuntimeMethod) Object.defineProperty(runtime, "buildContinuationPrompt", ownRuntimeMethod);
			else delete runtime.buildContinuationPrompt;
		}
		runtime = undefined;
	}
	return () => {
		active = false;
		restoreRuntime();
		if (registration) {
			const { proto, patch, manager } = registration;
			patch.registrations.delete(manager);
			if (--patch.count === 0) {
				if (proto.getGoalModeState === patch.wrapper) proto.getGoalModeState = patch.original;
				if (proto[PATCH] === patch) delete proto[PATCH];
			}
			registration = undefined;
		}
	};
}
