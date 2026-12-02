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
