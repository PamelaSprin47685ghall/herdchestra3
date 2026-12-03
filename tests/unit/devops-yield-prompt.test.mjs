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

const HEDGES = ["consider ", "you may ", "try to ", "when appropriate"];

describe("built-in Mainline and side fan-out", () => {
	test("fresh DevOps prompt embeds the full authoritative directive, side-as-expression, core findings protection, and anti-pitfall guardrails without hedging", () => {
		for (const phrase of [
			"the only right workflow",
			"topological critical path",
			"Mainline",
			"Drive the Mainline without flinching",
			"expression/signal channel — NOT work dispatch",
			"**Steward alone** decides whether to dispatch parallel cards, revise `kanban://K-xxx`, or acknowledge/dismiss (`emit: []`)",
			"Counter-intuitive core findings & contract tensions (welcome anytime — even on Mainline topics)",
			"Anti-pitfall rules NEVER chill honest core discoveries",
			"Ready-now parallel-work leads",
			"topologically ready right now",
			"zero dependency on your unfinished Mainline output, no file races",
			"multiply board throughput",
			"no `side` quota",
			"emitting zero `side` items is right",
			"No abdication",
			"Voicing a surprising Mainline finding while owning the Mainline is encouraged; offloading responsibility is forbidden",
			"tough subproblems",
			"trivial 1–2 line inline edits",
			"No premature downstream or acceptance work",
			"acceptance checks, parity audits, QA/review/verification passes",
			"prerequisites have not landed yet",
			"race on files you are actively editing",
			"duplicate the built-in post-DevOps QA stage",
		]) expect(prompt).toContain(phrase);
		for (const hedge of HEDGES) expect(prompt.toLowerCase()).not.toContain(hedge);
	});

	for (const kind of ["qa-revise", "resurrection", "recovery"]) {
		test(`${kind} resume prompt reinforces Mainline, side-as-expression, core findings, ready-now gate, and anti-pitfalls concisely without duplicating fresh copy`, () => {
			const rendered = buildDevOpsResumePrompt(card.id, { kind, feedback: "feedback", column: "done", reason: "reason" }, []);
			for (const phrase of [
				"the only right workflow",
				"topological critical path",
				"Mainline",
				"no serializing ready-now parallel work",
				"expression/signal channel, NOT work dispatch — Steward alone decides",
				"Voice counter-intuitive core findings, hidden constraints, or contract tensions anytime (even on Mainline topics)",
				"zero dependency on unfinished output, no file races",
				"Zero `side` items is right when neither applies",
				"Never abdicate own Mainline steps",
				"never propose premature acceptance, parity-audit, QA/verification, or downstream tasks ahead of landed prerequisites",
				"built-in post-DevOps QA owns acceptance",
			]) expect(rendered).toContain(phrase);
			expect(rendered).not.toContain("Operating Law — Mainline & `side` Expression Channel");
			for (const hedge of HEDGES) expect(rendered.toLowerCase()).not.toContain(hedge);
		});
	}

	test("OMP DevOps role, Steward system prompt, and kanban_propose tool align symmetrically on side-as-expression, core findings, ready-now fan-out, and anti-pitfalls", () => {
		const role = agentDefinition({ role: "devops", label: "DevOps" }).systemPrompt;
		for (const phrase of [
			"the only right workflow",
			"topological critical path",
			"Mainline",
			"expression/signal channel — NOT work dispatch; Steward alone decides",
			"Voice counter-intuitive core findings, surprising invariants, or contract tensions anytime (even on Mainline topics)",
			"executable immediately against current repo state, zero dependency on unfinished output, no file races",
			"multiply board throughput",
			"no `side` quota",
			"Never abdicate own Mainline steps",
			"never propose premature acceptance checks, parity audits, QA/verification passes, or downstream tasks ahead of landed prerequisites",
			"built-in post-DevOps QA owns acceptance",
		]) expect(role).toContain(phrase);
		for (const hedge of HEDGES) expect(role.toLowerCase()).not.toContain(hedge);

		const steward = buildStewardSystemPrompt();
		for (const phrase of [
			"`side` expression/signal channel — NOT work dispatch: Steward alone decides",
			"counter-intuitive core findings, hidden constraints, or contract tensions — even on active Mainline topics",
			"genuinely orthogonal, ready-now parallel-work leads executable immediately against current repo state",
			"Actively reject and dismiss with `emit: []` anti-pattern `side` proposals",
			"duty-shirking dumps of a card's own Mainline steps",
			"premature acceptance checks, parity audits, QA/review/verification passes, or downstream work whose prerequisites have not landed yet",
			"built-in post-DevOps QA owns acceptance",
			"race on files actively edited by in-flight cards",
		]) expect(steward).toContain(phrase);

		const tool = createEngine().tools.find(({ name }) => name === "kanban_propose");
		for (const phrase of [
			"`side` expression/signal channel — NOT work dispatch; Steward alone decides",
			"voice counter-intuitive core findings, surprising invariants, hidden constraints, risks, blockers, or contract-revision needs anytime — even on Mainline topics",
			"anti-pitfall rules never chill honest core discoveries",
			"genuinely orthogonal, ready-now parallel-work leads",
			"runnable right now against current repo state, zero dependency on unfinished Mainline output, no racing on in-flight files",
			"multiply board throughput",
			"No `side` quota",
			"NEVER use `side` to abdicate own Mainline steps",
			"NEVER propose premature acceptance checks, parity audits, QA/review/verification passes, or downstream work ahead of landed prerequisites",
			"built-in post-DevOps QA owns acceptance",
			"dismisses anti-pattern proposals",
		]) expect(tool.description).toContain(phrase);
		for (const hedge of HEDGES) expect(tool.description.toLowerCase()).not.toContain(hedge);

		const itemsDesc = tool.parameters.properties.items.description;
		for (const phrase of [
			"`side` expressions to send to Steward without waiting (Steward decides whether to dispatch, revise, or acknowledge)",
			"counter-intuitive core findings, discoveries, blockers, or card-revision signals (welcome anytime, even on Mainline topics)",
			"genuinely orthogonal, ready-now parallel-work leads",
			"zero dependency on unfinished output, no file races — never Mainline abdication or premature acceptance/audit/QA tasks",
		]) expect(itemsDesc).toContain(phrase);
		for (const hedge of HEDGES) expect(itemsDesc.toLowerCase()).not.toContain(hedge);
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
