import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProcessRegistry, resetProcessRegistry } from "../../host-omp/src/host/process-registry.mjs";
import { createTaskRunner } from "../../host-omp/src/host/task-runner.mjs";

test("completes Workers as standard tasks without goalRuntime, preserves startup errors, and honors abort", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-task-"));
	try {
		const bindings = new Map();
		const controller = new AbortController();
		const runner = createTaskRunner({
			pi: {},
			runtime: {},
			getRootContext: () => ({ cwd }),
			registry: { bindAgent: (id, value) => bindings.set(id, value), unbindAgent: (id) => bindings.delete(id) },
			runSubprocessOverride: async (input) => {
				const binding = bindings.get(input.id);
				if (input.task === "standard") {
					binding.onContract([], {
						model: { provider: "p", id: "m" },
						configuredThinkingLevel: () => "off",
					});
					return { exitCode: 0, output: "verified T-001" };
				}
				if (input.task === "assistant-fallback") {
					binding.onAssistantText("stale pre-tool chatter");
					binding.onAssistantText(null);
					binding.onAssistantText("final turn report");
					return { exitCode: 0, output: "" };
				}
				if (input.task === "startup-fail") {
					// Fails before session_start/onContract ever fires — must preserve real error!
					return { exitCode: 1, error: "Model endpoint unreachable" };
				}
				if (input.task === "abort") {
					controller.abort("USER_CANCEL");
					return { exitCode: 0 };
				}
				return { exitCode: 0 };
			},
		});
		const run = (workerId, prompt, signal) =>
			runner.run({ id: `${workerId}#1`, workerId, role: "worker", epoch: 1, prompt, signal });
		const [okRes, fallbackRes, errRes, abortRes] = await Promise.all([
			run("W-001", "standard"),
			run("W-002", "assistant-fallback"),
			run("W-003", "startup-fail"),
			run("W-004", "abort", controller.signal),
		]);
		expect(okRes).toMatchObject({ ok: true, aborted: false, error: null, text: "verified T-001" });
		expect(fallbackRes).toMatchObject({ ok: true, aborted: false, error: null, text: "final turn report" });
		expect(errRes).toMatchObject({
			ok: false,
			aborted: false,
			error: "Model endpoint unreachable",
			sessionError: "Model endpoint unreachable",
		});
		expect(abortRes).toMatchObject({ ok: false, aborted: true });
	} finally {
		await rm(cwd, { force: true, recursive: true });
	}
});

test("cancelling while a parked Worker session revives prevents prompt admission and releases its native handle", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-parked-"));
	const registry = getProcessRegistry();
	try {
		const controller = new AbortController();
		const ready = Promise.withResolvers();
		const revived = Promise.withResolvers();
		const parentFile = join(cwd, "root.jsonl");
		const artifactsDir = join(cwd, "root");
		const sessionFile = join(artifactsDir, "W-001-worker.jsonl");
		await mkdir(artifactsDir, { recursive: true });
		await writeFile(sessionFile, '{"type":"session"}\n');

		let released = false;
		const regEntries = new Map();
		const ompRegistry = {
			get: (id) => regEntries.get(id),
			register: (entry) => {
				regEntries.set(entry.id, entry);
				return entry;
			},
			unregister: (id) => regEntries.delete(id),
		};
		const runtime = {
			VERSION: "19.4.1",
			AgentRegistry: { global: () => ompRegistry },
			AgentLifecycleManager: {
				global: () => ({
					async release(id) {
						released = true;
						regEntries.delete(id);
					},
				}),
			},
			async runSubagentFollowUpTurn(input) {
				ready.resolve();
				await revived.promise;
				return { exitCode: 0, output: input.message };
			},
		};
		const tools = [{ name: "read", description: "Read", parameters: { type: "object" } }];
		const runner = createTaskRunner({
			pi: { getAllTools: () => tools },
			runtime,
			registry,
			getRootContext: () => ({
				cwd,
				agent: { id: "Main" },
				sessionManager: { getSessionFile: () => parentFile, getSessionId: () => "root" },
			}),
			runSubprocessOverride: async (input) => {
				const binding = registry.bindingOf(input.id);
				await writeFile(join(input.artifactsDir, `${input.id}.jsonl`), '{"type":"session"}\n');
				binding.onContract(tools, {
					model: { provider: "p", id: "m" },
					configuredThinkingLevel: () => "off",
				});
				return { exitCode: 0, resolvedModel: "p/m" };
			},
		});

		const first = await runner.run({
			id: "W-001#1",
			workerId: "W-001",
			role: "worker",
			epoch: 1,
			prompt: "initial",
			model: "p/m",
		});
		expect(first.sessionRef).toBeTruthy();

		const pending = runner.run({
			id: "W-001#2",
			workerId: "W-001",
			role: "worker",
			epoch: 2,
			prompt: "initial",
			resumePrompt: "delta",
			allowResume: true,
			sessionRef: first.sessionRef,
			model: "p/m",
			signal: controller.signal,
		});
		await ready.promise;
		controller.abort("CANCEL");
		revived.resolve();
		const res = await pending;
		expect(res.aborted).toBe(true);
		expect(released).toBe(true);
	} finally {
		resetProcessRegistry();
		await rm(cwd, { force: true, recursive: true });
	}
});
