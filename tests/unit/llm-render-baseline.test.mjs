import { expect, test } from "bun:test";
import { measureLlmRenderBaseline } from "./llm-render-harness.mjs";

for (const { name, limit, chars } of measureLlmRenderBaseline()) {
	test(`${name} stays within ${limit} characters`, () => {
		expect(chars).toBeLessThanOrEqual(limit);
	});
}
