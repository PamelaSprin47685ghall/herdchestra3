import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDevOpsPrompt, buildDevOpsResumePrompt, buildStewardSystemPrompt } from "../../src/station/domain/prompts.mjs";
import { createEngine } from "../../src/engine.mjs";
import { agentDefinition } from "../../host-omp/src/domain/task-runner-policy.mjs";

const card = {
	id: "K-025",
	title: "closed-loop slice before yield",
	mission: "m",
	guards: ["g"],
	checks: ["c"],
	gen: 0,
	revisions: 0,
	scope: [],
	lastFeedback: null,
};

const prompt = buildDevOpsPrompt(card, null);

describe("built-in Mainline and side fan-out", () => {
	test("fresh DevOps prompt embeds the full authoritative directive without user overrides", () => {
		for (const phrase of [
			"the only right workflow",
			"topological critical path",
			"Mainline",
			"Drive the Mainline without flinching",
			"parallelizable investigations",
			"do not strictly block your next Mainline step",
			"`side` channel via `kanban_propose`",
			"chokes the critical path",
			"starves idle parallel workers",
			"multiplies board throughput",
			"never offload core Mainline work or trivial 1–2 line inline edits",
		]) expect(prompt).toContain(phrase);
		for (const hedge of ["consider ", "you may ", "when appropriate"]) expect(prompt.toLowerCase()).not.toContain(hedge);
	});

	for (const kind of ["qa-revise", "resurrection", "recovery"]) {
		test(`${kind} resume prompt reinforces Mainline & side fan-out concisely without duplicating fresh copy`, () => {
			const rendered = buildDevOpsResumePrompt(card.id, { kind, feedback: "feedback", column: "done", reason: "reason" }, []);
			for (const phrase of [
				"the only right workflow",
				"topological critical path",
				"Mainline",
				"no serializing parallel work",
				"`side` channel via `kanban_propose`",
				"multiplies board throughput",
				"Keep core Mainline work and trivial 1–2 line edits in-hand",
			]) expect(rendered).toContain(phrase);
			expect(rendered).not.toContain("Operating Law — Mainline & `side` Fan-Out");
		});
	}

	test("OMP DevOps role, Steward system prompt, and kanban_propose tool align on Mainline fan-out", () => {
		const role = agentDefinition({ role: "devops", label: "DevOps" }).systemPrompt;
		for (const phrase of [
			"the only right workflow",
			"topological critical path",
			"Mainline",
			"`side` channel via `kanban_propose`",
			"multiplies board throughput",
			"Never offload core Mainline steps or trivial 1–2 line edits",
		]) expect(role).toContain(phrase);

		const steward = buildStewardSystemPrompt();
		for (const phrase of [
			"proactive off-Mainline fan-out",
			"deliberate throughput multiplication",
			"dispatch parallel cards when genuinely orthogonal",
		]) expect(steward).toContain(phrase);

		const tool = createEngine().tools.find(({ name }) => name === "kanban_propose");
		for (const phrase of [
			"fire-and-forget `side` channel",
			"parallelizable investigations off the DevOps Mainline",
			"multiplying board throughput",
			"Never offload core Mainline steps or trivial 1–2 line inline edits",
		]) expect(tool.description).toContain(phrase);
		expect(tool.parameters.properties.items.description).toContain("fire onto the `side` channel immediately without waiting");
	});
});

describe("devops prompt: closed-loop slice before proactive yield", () => {
	test("links the assigned report and distinguishes each departure", () => {
		expect(prompt).toContain("kanban://K-025/devops/SKILL.md");
		for (const op of ["complete", "pause", "drop"]) expect(prompt).toContain(`goal({ op: "${op}" })`);
	});

	test("prompts module stays synchronous with zero host-omp imports", () => {
		const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
		const source = readFileSync(join(srcDir, "station", "domain", "prompts.mjs"), "utf8");
		expect(source).not.toContain("host-omp");
		expect(source).not.toContain("@oh-my-pi");
		expect(source).not.toContain("await ");
	});
});
