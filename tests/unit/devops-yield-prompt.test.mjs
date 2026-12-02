import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDevOpsPrompt } from "../../src/station/domain/prompts.mjs";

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

describe("devops prompt: closed-loop slice before proactive yield", () => {
	test("instructs completing a verified closed-loop slice before yielding on oversized cards", () => {
		expect(prompt).toContain("closed-loop slice");
		expect(prompt).toContain("do NOT abandon it with zero progress");
		expect(prompt).toContain("clean, self-contained, verified");
		expect(prompt).toContain("lint/targeted tests green");
	});

	test("requires exact completed vs remaining handoff on yield", () => {
		expect(prompt).toContain("factual handoff");
		expect(prompt).toContain("exactly what was completed & verified");
		expect(prompt).toContain("remaining slice(s) need follow-up cards");
	});

	test("preserves zero-edit yield only for genuine hard contradictions", () => {
		expect(prompt).toContain("Only yield with zero edits");
		expect(prompt).toContain("yield immediately");
		expect(prompt).toContain('kanban_finish({ status: "yield", report })');
		expect(prompt).toContain("hard contradiction");
		expect(prompt).toContain("touching code would cause harm");
	});

	test("does not regress existing devops contract sections", () => {
		expect(prompt).toContain("kanban_propose");
		expect(prompt).toContain("kanban_finish");
		expect(prompt).toContain("Guarded Commands");
		expect(prompt).toContain("AI Manual Checks");
		expect(prompt).toContain("Strict contract");
	});

	test("prompts module stays synchronous with zero host-omp imports", () => {
		const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
		const source = readFileSync(join(srcDir, "station", "domain", "prompts.mjs"), "utf8");
		expect(source).not.toContain("host-omp");
		expect(source).not.toContain("@oh-my-pi");
		expect(source).not.toContain("await ");
	});
});
