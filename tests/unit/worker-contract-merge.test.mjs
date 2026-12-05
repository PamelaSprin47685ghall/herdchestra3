// Regression coverage for L2 rule-merge (T-009): worker operating rules live
// exclusively in the agent systemPrompt (single authoritative source); the
// cold-start prompt carries only run-specific data (identity, IDs, closure,
// dynamic board state), and the resume prompt states the assigned IDs exactly
// once. Resurrected workers keep the full contract because resume requires an
// exact compatibilityKey match over agent.systemPrompt — see
// task-runner-policy.mjs compatibilityKey()/canResumeSession().
import { describe, expect, test } from "bun:test";
import { agentDefinition } from "../../host-omp/src/domain/task-runner-policy.mjs";
import { planWorkerSpec, projectSummary } from "../../src/station/domain/board-planners.mjs";
import { createInitialBoardState } from "../../src/station/domain/board-state.mjs";

function fixture() {
	const fact = { id: "F-001", value: "Build it. Write docs." };
	const first = { id: "T-001", kind: "root", sourceFactId: fact.id, key: "Build it.", value: "Tests pass.", status: "pending", dependAll: [] };
	const second = { id: "T-002", kind: "root", sourceFactId: fact.id, key: "Write docs.", value: "Docs written.", status: "pending", dependAll: [first.id] };
	const worker = { id: "W-001", status: "running", todos: [first.id, second.id] };
	const state = { ...createInitialBoardState(), revision: 3, facts: [fact], todos: [first, second] };
	const running = { ...state, workers: [worker] };
	const summary = projectSummary(running, 1, {});
	return { fact, first, second, worker, running, summary };
}

function specs({ worker, running, summary }) {
	const fresh = planWorkerSpec({ worker, epoch: 1 }, running, summary, null);
	const resume = planWorkerSpec({
		worker: { ...worker, sessionRef: { agentId: "W-001-worker" } },
		epoch: 2,
		pendingResume: { kind: "resurrection" },
	}, running, summary, null);
	return { fresh, resume };
}

describe("L2 worker contract merge", () => {
	test("agent systemPrompt is the single authoritative rule source", () => {
		const systemPrompt = agentDefinition({ label: "x" }).systemPrompt;
		// Verbatim closure contract.
		expect(systemPrompt).toContain("verbatim, authoritative contract");
		expect(systemPrompt).toContain("/value");
		// Whiteboard mechanics with the full derived-Todo creation syntax.
		expect(systemPrompt).toContain("directory listing is unsupported");
		expect(systemPrompt).toContain('write("todo://new:<slug>/key"');
		expect(systemPrompt).toContain('write("todo://new:<slug>/value"');
		// Mechanism-enforced rules keep Steward-exclusive /status guidance.
		expect(systemPrompt).toContain("/status");
		expect(systemPrompt).toContain("Steward");
		expect(systemPrompt).toContain("exclusively for Steward");
		// Single-pass accountability without separate audit hops.
		expect(systemPrompt).not.toContain("git diff slice");
		expect(systemPrompt).toContain("self-contained delivery");
		expect(systemPrompt).toContain("without a separate follow-up audit pass");
		// Exit semantics: evidence in final response, recorded as todo://A-xxx.
		expect(systemPrompt).toContain("prose summary files");
		expect(systemPrompt).toContain("todo://A-xxx");
		expect(systemPrompt).toContain("ready for immediate `/status = done`");
		expect(systemPrompt).toContain("todo_side");
		expect(systemPrompt).toContain("strictly for decisive mid-run insights");
	});

	test("cold-start prompt drops the duplicated Operating Contract but keeps run-specific data", () => {
		const { fresh } = specs(fixture());
		// Rule text must not be re-echoed in the task message.
		expect(fresh.prompt).not.toContain("Operating Contract");
		expect(fresh.prompt).not.toContain("directory listing is unsupported");
		expect(fresh.prompt).not.toContain("todo_side");
		expect(fresh.prompt).not.toContain("prose summary");
		expect(fresh.prompt).not.toContain("/status");
		expect(fresh.prompt).not.toContain("critical path");
		// Decision-critical dynamic content survives.
		expect(fresh.prompt).toContain("W-001");
		expect(fresh.prompt).toContain("## Assigned Target IDs\n- T-001\n- T-002");
		expect(fresh.prompt).toContain("## Transitive Closure (YAML)");
		expect(fresh.prompt).toContain("F-001:");
		expect(fresh.prompt).toContain("Build it. Write docs.");
		expect(fresh.prompt).toContain("## Board Brief\nWhiteboard [T(ready:");
		// The prompt points at the authoritative rule source instead of repeating it.
		expect(fresh.prompt).toContain("system prompt carries the full operating contract");
	});

	test("resume prompt states assigned IDs exactly once and drops finish-rule repetition", () => {
		const { resume } = specs(fixture());
		const text = resume.resumePrompt;
		expect(text).not.toContain("**T-001**");
		expect(text).not.toContain("Finish as a standard task");
		expect(text).not.toContain("recorded automatically");
		expect(text).not.toContain("todo_side");
		// The assigned-IDs enumeration appears exactly once — in the YAML list —
		// never again as bold repetition inside the resume directive line.
		const idsSection = text.slice(0, text.indexOf("## Updated"));
		expect((idsSection.match(/T-001/g) ?? []).length).toBe(1);
		expect((idsSection.match(/T-002/g) ?? []).length).toBe(1);
		// Incremental closure delta (the whole point of resurrection) survives.
		expect(text).toContain("## Updated / Added Closure Nodes (YAML)");
		expect(text).toContain("F-001:");
	});

	test("resurrection keeps rules via contract: compatibilityKey fingerprints agent.systemPrompt", async () => {
		const { compatibilityKey, canResumeSession } = await import("../../host-omp/src/domain/task-runner-policy.mjs");
		const runtime = { VERSION: "test" };
		const inventory = [{ name: "read", description: "d", parameters: {} }];
		const base = { runtime, inventory, extensions: [], selector: null, effort: undefined };
		const keyA = compatibilityKey({ ...base, agent: agentDefinition({ label: "x" }) });
		// Any drift in the systemPrompt changes the key...
		const drifted = { ...agentDefinition({ label: "x" }), systemPrompt: "drifted" };
		const keyB = compatibilityKey({ ...base, agent: drifted });
		expect(keyA).toBeTruthy();
		expect(keyB).toBeTruthy();
		expect(keyA).not.toBe(keyB);
		// ...and resume is only admitted when the stored key matches exactly,
		// so a resumed session provably carries the same systemPrompt rules.
		const admit = canResumeSession({
			allowResume: true,
			resumePrompt: "resume",
			sessionRef: { agentId: "a", sessionFile: "f", compatibilityKey: keyA, toolFingerprint: "fp" },
			agentId: "a",
			sessionFile: "f",
			compatibilityKey: keyA,
			hasSessionFile: true,
			nativeRegistry: null,
			runFollowUp: () => {},
		});
		expect(admit).toBe(true);
		const deny = canResumeSession({
			allowResume: true,
			resumePrompt: "resume",
			sessionRef: { agentId: "a", sessionFile: "f", compatibilityKey: keyB, toolFingerprint: "fp" },
			agentId: "a",
			sessionFile: "f",
			compatibilityKey: keyA,
			hasSessionFile: true,
			nativeRegistry: null,
			runFollowUp: () => {},
		});
		expect(deny).toBe(false);
	});
});
