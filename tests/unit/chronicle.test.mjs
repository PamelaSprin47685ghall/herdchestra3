import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDevOpsChronicle } from "../../host-omp/src/host/chronicle-reader.mjs";
import { renderDevOpsChronicle } from "../../src/station/domain/chronicle.mjs";
import { planStageSpec } from "../../src/station/domain/board-planners.mjs";

const assistant = (...content) => ({ role: "assistant", content });
const text = (value) => ({ type: "text", text: value });
const call = (name, args) => ({ type: "toolCall", name, arguments: args });
const message = (id, parentId, value) => ({ type: "message", id, parentId, message: typeof value === "string" ? assistant(text(value)) : value });

test("QA fresh, revision revival and recovery prompts do not duplicate the DevOps delivery", () => {
	const sentinel = "distinctive final report sentinel";
	const card = { id: "K-001", title: "Review", revisions: 1, scope: [], devopsReport: sentinel,
		devopsDeliverable: { text: sentinel, siblings: ["proof.txt"] }, devopsSessionRef: { sessionFile: "devops.jsonl" },
		qaSessionRef: { agentId: "qa" }, qaContextManifest: { "SKILL.md": "old" } };
	const qa = planStageSpec({ stage: "qa", card, epoch: 1 }, null, null);
	const files = [{ path: "SKILL.md", text: "mission guards checks", hash: "new" }];
	const history = { messages: [assistant(text("independent process evidence"))], after: 0, cursor: {} };
	const freshAndRevival = qa.buildPrompt(files, "mission guards checks", null, history);
	const recovery = qa.buildPrompt(undefined, "mission guards checks", null, history);
	for (const prompt of [freshAndRevival.prompt, freshAndRevival.resumePrompt, recovery.prompt]) {
		expect(prompt).not.toContain(sentinel);
		expect(prompt).not.toContain("devops/proof.txt");
		expect(prompt).toContain("independent process evidence");
	}
	expect(freshAndRevival.prompt).toContain("mission guards checks");
	expect(freshAndRevival.prompt).toContain("kanban_verdict");
	expect(freshAndRevival.resumePrompt).toContain("mission guards checks");
});

test("QA chronicle reverses assistant message groups and preserves lite2 Pug attributes verbatim", () => {
	const messages = [
		assistant(text("  Older conclusion  "), call("wait"), call("empty", {}), call("none", null)),
		{ role: "user", content: [text("hidden user")] },
		{ role: "custom", content: [text("hidden bookkeeping")] },
		{ role: "system", content: [text("hidden system")] },
		assistant(text("\nNewest conclusion\n  indented continuation \t"), { type: "thinking", thinking: "hidden reasoning" },
			call("inspect", { title: 'two\n"lines" \\', nested: [{ id: 5 }], empty: undefined, flag: true }),
			text("  "), call("array", [1, false]), call("primitive", false), call("string", "yes"), text(42),
			{ type: "toolResult", text: "hidden misplaced result" }),
		{ role: "toolResult", isError: true, content: [text("hidden error")] },
	];
	const header = "[DevOps chronicle — REVERSE CHRONOLOGICAL (newest assistant turn first); tool results and thinking omitted; history only, verify independently]";
	const newer = ["Newest conclusion\n  indented continuation", 'inspect(title="two\\n\\"lines\\" \\\\", nested=[{"id":5}], empty=undefined, flag=true)', "array([1,false])", "primitive(false)", 'string("yes")', "42"];
	const end = "[End DevOps chronicle]";
	expect(renderDevOpsChronicle(messages)).toBe([header, ...newer, "Older conclusion", "wait()", "empty()", "none()", end].join("\n"));
	expect(renderDevOpsChronicle(messages, { after: 1, incremental: true })).toBe([header.replace("chronicle", "chronicle (new since previous review)"), ...newer, end].join("\n"));
	expect(renderDevOpsChronicle([messages[1], messages[5]])).toBe("");
});

test("JSONL reader follows the selected branch, and cannot reuse a cursor across branches or rewrites", async () => {
	const dir = await mkdtemp(join(tmpdir(), "herd-chronicle-"));
	try {
		const file = join(dir, "devops.jsonl");
		expect(await readDevOpsChronicle(file)).toBeNull();
		const head = { type: "session", id: "original-session" };
		const root = message("root", null, { role: "user", content: [text("prompt")] });
		const old = message("old", "root", "prior assistant");
		const terminal = message("terminal", "old", { role: "toolResult", content: [text("prior tool output")] });
		const superseded = message("other", "root", "superseded assistant");
		const orphan = message("orphan", "missing", "orphaned assistant");
		const append = async (entries, partial = "") => writeFile(file, entries.map((entry) => JSON.stringify(entry) + "\n").join("") + partial);
		await append([head, root, old, terminal, superseded, orphan, { activeLeafId: "terminal" }], '{"activeLeafId":');
		const first = await readDevOpsChronicle(file);
		expect(first.messages).toEqual([old.message]);
		expect(first.cursor).toMatchObject({ sessionFile: file, lastEntryId: "terminal", messageCount: 1 });
		const newFirst = message("new-first", "terminal", "new first");
		const newLast = message("new-last", "new-first", "new last");
		await append([head, root, old, terminal, superseded, newFirst, newLast, orphan], '{"type":"message"');
		const second = await readDevOpsChronicle(file, first.cursor);
		expect(second.messages).toEqual([old.message, newFirst.message, newLast.message]);
		expect(second.after).toBe(1);
		expect((await readDevOpsChronicle(file, second.cursor)).after).toBe(3);
		expect((await readDevOpsChronicle(file, { ...first.cursor, sessionFile: "different.jsonl" })).after).toBeNull();
		await append([head, root, old, terminal, superseded, newFirst, newLast, { activeLeafId: "other" }]);
		expect(await readDevOpsChronicle(file, second.cursor)).toMatchObject({ messages: [superseded.message], after: null });
		await append([head, root, message("old", "root", "rewritten, same IDs"), terminal, newFirst, newLast]);
		expect((await readDevOpsChronicle(file, first.cursor)).after).toBeNull();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
