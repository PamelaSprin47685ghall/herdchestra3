// Property-based tests for host-omp-ui/web/src: MessageLog persistent vector & slice
// equivalence, diffFrom, TurnGroup resumable equivalence, stream-batcher, windowed-range,
// safe-links, stable* reference identity, form-model, and web store reducer immutability
// (审计.md §7.7).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
	fieldError,
	initialValues,
	normalizeForm,
	serializeForm,
} from "../../host-omp-ui/web/src/components/interaction/form-model.ts";
import {
	buildTurnGroups,
	buildTurnGroupsResumable,
} from "../../host-omp-ui/web/src/lib/build-steps.ts";
import {
	externalLinkAttributes,
	sanitizeExternalUrl,
} from "../../host-omp-ui/web/src/lib/safe-links.ts";
import {
	intentFromPosition,
	tailWindow,
} from "../../host-omp-ui/web/src/lib/windowed-range.ts";
import { MessageLog } from "../../host-omp-ui/web/src/protocol/message-log.ts";
import {
	sameModel,
	stableModel,
	stableModels,
	stableStringArray,
	stableText,
} from "../../host-omp-ui/web/src/protocol/reducers/stable.ts";
import { createInitialWebState, reduceWebState } from "../../host-omp-ui/web/src/protocol/store.ts";
import { createStreamBatcher } from "../../host-omp-ui/web/src/protocol/stream-batcher.ts";

// ---------------------------------------------------------------------------
// 7.7.1 MessageLog persistent vector (WEB-1 .. WEB-4)
// ---------------------------------------------------------------------------
describe("host-omp-ui/web/protocol/message-log — 持久向量与 slice 同余 (WEB-1..4)", () => {
	test("WEB-1 & WEB-2 & WEB-4 (皇冠级): MessageLog 语义等价数组、slice 与 Array.prototype.slice 完全一致且不可变", () => {
		const idxArgArb = fc.oneof(
			fc.integer({ min: -12, max: 12 }),
			fc.constantFrom(undefined, NaN, Infinity, -Infinity, 1.7, -2.3, 0, -0),
		);

		fc.assert(
			fc.property(
				fc.array(fc.record({ id: fc.string({ minLength: 1, maxLength: 6 }) }), { maxLength: 10 }),
				idxArgArb,
				idxArgArb,
				(items, start, end) => {
					const log = MessageLog.from(items);
					expect(log.length).toBe(items.length);
					expect(log.toArray()).toEqual(items);
					expect([...log]).toEqual(items);
					for (let i = 0; i < items.length; i++) {
						expect(log.at(i)).toBe(items[i]);
					}
					expect(log.at(items.length)).toBeUndefined();

					// WEB-2: slice(start, end) matches Array.prototype.slice verbatim
					expect(log.slice(start, end)).toEqual(items.slice(start, end));

					// WEB-4: append returns new instance without mutating original
					const appended = log.append({ id: "extra" });
					expect(log.length).toBe(items.length);
					expect(appended.length).toBe(items.length + 1);
				},
			),
			{ numRuns: 400 },
		);
	});

	test("WEB-3: diffFrom 自反、祖先精确首差异、非祖先保守返回 0", () => {
		fc.assert(
			fc.property(
				fc.array(fc.record({ id: fc.stringMatching(/^m[0-9]{1,2}$/) }), { minLength: 1, maxLength: 8 }),
				fc.integer({ min: 0, max: 7 }),
				(items, editIdx) => {
					const logA = MessageLog.from(items);
					// Reflexive: diffFrom itself === length
					expect(logA.diffFrom(logA)).toBe(logA.length);

					// Ancestor append: first diff === old length
					const logAppended = logA.append({ id: "tail" });
					expect(logAppended.diffFrom(logA)).toBe(logA.length);

					// Replace at index i: first diff === i
					const idx = editIdx % items.length;
					const logReplaced = logA.replace(idx, { id: "edited" });
					expect(logReplaced.diffFrom(logA)).toBe(idx);

					// Unrelated log: conservative 0
					const unrelated = MessageLog.from([{ id: "other" }]);
					expect(unrelated.diffFrom(logA)).toBe(0);
				},
			),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// 7.7.2 Resumable TurnGroups equivalence (WEB-11, WEB-12)
// ---------------------------------------------------------------------------
describe("host-omp-ui/web/lib/build-steps — 分组差分等价 (WEB-11..12)", () => {
	test("WEB-11 & WEB-12 (皇冠级): buildTurnGroupsResumable(M', cache) === buildTurnGroups(M')", () => {
		const msgSpecArb = fc.array(
			fc.record({
				role: fc.constantFrom("user", "assistant"),
				text: fc.stringMatching(/^[a-z0-9]{1,12}$/),
			}),
			{ minLength: 1, maxLength: 10 },
		);

		fc.assert(
			fc.property(
				msgSpecArb,
				fc.stringMatching(/^[a-z0-9]{1,10}$/),
				(specs, appendedText) => {
					const baseMsgs = specs.map((s, i) => ({
						id: `m${i}`,
						role: s.role,
						timestamp: 1000 + i,
						blocks: [{ type: "text", text: s.text }],
					}));
					const log1 = MessageLog.from(baseMsgs);
					const firstPass = buildTurnGroupsResumable(log1, null);

					const log2 = log1.append({
						id: `m${baseMsgs.length}`,
						role: "assistant",
						timestamp: 2000,
						blocks: [{ type: "text", text: appendedText }],
					});
					const incremental = buildTurnGroupsResumable(log2, firstPass.cache);
					const fresh = buildTurnGroups(log2);
					expect([...incremental.groups]).toEqual([...fresh]);
				},
			),
			{ numRuns: 200 },
		);
	});
});

// ---------------------------------------------------------------------------
// 7.7.3 Web Store reducer immutability, cross-session drop, draft.sync (WEB-6..8, WEB-10)
// ---------------------------------------------------------------------------
describe("host-omp-ui/web/protocol/store & stable — 不可变性、跨会话隔离与引用稳定 (WEB-6..10)", () => {
	test("WEB-6 & WEB-7 & WEB-8: 跨会话帧丢弃返回原引用；draft.sync rev <= state.rev 返回原引用", () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^sess-[a-z0-9]{2,6}$/),
				fc.stringMatching(/^sess-[a-z0-9]{2,6}$/),
				fc.integer({ min: 1, max: 20 }),
				(activeSess, otherSess, rev) => {
					fc.pre(activeSess !== otherSess);
					let st = createInitialWebState();
					st = reduceWebState(st, { type: "session.select", sessionId: activeSess });

					// Cross-session frame dropped with exact same reference
					const afterForeign = reduceWebState(st, {
						type: "draft.sync",
						sessionId: otherSess,
						rev: rev + 10,
						text: "foreign",
					});
					expect(afterForeign).toBe(st);

					// Valid draft.sync advances rev
					const accepted = reduceWebState(st, {
						type: "draft.sync",
						sessionId: activeSess,
						rev,
						text: "hello",
					});
					// Stale draft.sync (rev <= current) returns exact same reference
					const stale = reduceWebState(accepted, {
						type: "draft.sync",
						sessionId: activeSess,
						rev,
						text: "stale-overwrite",
					});
					expect(stale).toBe(accepted);
				},
			),
			{ numRuns: 200 },
		);
	});

	test("WEB-6 & WEB-7 & WEB-8: kanban.update / kanban.card_log 归约、未知帧引用不变与跨会话隔离", () => {
		const boardArb = fc.record({
			version: fc.nat({ max: 5 }),
			revision: fc.nat({ max: 1000 }),
			enginePaused: fc.boolean(),
			globalPause: fc.boolean(),
			pauseReason: fc.oneof(fc.constant(null), fc.string({ maxLength: 20 })),
			counts: fc.record({ todo: fc.nat({ max: 20 }), inProgress: fc.nat({ max: 20 }), done: fc.nat({ max: 20 }) }),
			cards: fc.array(
				fc.record({
					id: fc.stringMatching(/^K-[0-9]{1,3}$/),
					column: fc.constantFrom("todo", "in-progress", "done"),
					title: fc.string({ maxLength: 30 }),
				}),
				{ maxLength: 6 },
			),
		});

		fc.assert(
			fc.property(boardArb, (board) => {
				let st = createInitialWebState();
				// Both accepted shapes: `{type, board}` and `{type, payload:{board}}`.
				st = reduceWebState(st, { type: "kanban.update", board });
				expect(st.kanban).toEqual(board);

				const viaPayload = reduceWebState(createInitialWebState(), {
					type: "kanban.update",
					payload: { board },
				});
				expect(viaPayload.kanban).toEqual(board);

				// A frame without a board is a no-op returning the same reference.
				const unchanged = reduceWebState(st, { type: "kanban.update" });
				expect(unchanged).toBe(st);

				// card logs are keyed per card and never drop an earlier key.
				const withLog = reduceWebState(st, {
					type: "kanban.card_log",
					cardId: board.cards[0]?.id ?? "K-1",
					entries: [{ t: 1, type: "tool", toolName: "read", text: "x" }],
				});
				expect(withLog.kanban).toEqual(board);
				const missing = reduceWebState(withLog, { type: "kanban.card_log", cardId: "K-9999" });
				expect(missing).toBe(withLog);
			}),
			{ numRuns: 200 },
		);

		// A kanban frame for another session is dropped, like every live frame.
		const foreign = reduceWebState(
			reduceWebState(createInitialWebState(), { type: "session.select", sessionId: "sess-a1" }),
			{ type: "kanban.update", sessionId: "sess-b2", board: { revision: 1, cards: [] } },
		);
		expect(foreign.kanban).toBeNull();
	});

	test("WEB-10 & WEB-21: stable* 引用稳定，sameModel 自反且对称", () => {
		const modelArb = fc.record({
			provider: fc.constantFrom("anthropic", "openai", "google"),
			id: fc.stringMatching(/^[a-z][a-z0-9-]{1,9}$/),
			name: fc.constant("Test Model"),
		});

		fc.assert(
			fc.property(modelArb, modelArb, (m1, m2) => {
				expect(sameModel(m1, m1)).toBe(true);
				expect(sameModel(m1, m2)).toBe(sameModel(m2, m1));
				const norm1 = stableModel(m1, null);
				expect(stableModel({ ...norm1 }, norm1)).toBe(norm1);
				const normList = stableModels([m1, m2], []);
				expect(stableModels(normList.map((x) => ({ ...x })), normList)).toBe(normList);
			}),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(fc.array(fc.string({ maxLength: 10 }), { maxLength: 6 }), (arr) => {
				expect(stableStringArray([...arr], arr)).toBe(arr);
				expect(stableText("abc", "abc")).toBe("abc");
			}),
			{ numRuns: 150 },
		);
	});
});

// ---------------------------------------------------------------------------
// 7.7.4 Stream batcher, Windowed range, Safe links, Form model (WEB-18..22)
// ---------------------------------------------------------------------------
describe("host-omp-ui/web — 流批处理、窗口边界、外链安全与表单模型 (WEB-18..22)", () => {
	test("WEB-18: createStreamBatcher 合并相邻同键 delta 且终态帧同步冲刷", () => {
		fc.assert(
			fc.property(
				fc.array(fc.string({ minLength: 1, maxLength: 10 }), { minLength: 1, maxLength: 12 }),
				(chunks) => {
					const flushed = [];
					const batcher = createStreamBatcher({ flush: (frames) => flushed.push(...frames) });
					for (const ch of chunks) {
						batcher.push({
							type: "transcript.delta",
							kind: "text_delta",
							messageId: "m1",
							blockIndex: 0,
							delta: ch,
						});
					}
					// Terminal frame forces synchronous flush (or explicit flushNow)
					batcher.push({ type: "transcript.delta", kind: "message_end", messageId: "m1" });
					batcher.flushNow();
					const totalDelta = flushed
						.filter((f) => f.kind === "text_delta")
						.map((f) => f.delta)
						.join("");
					expect(totalDelta).toBe(chunks.join(""));
					expect(flushed[flushed.length - 1].kind).toBe("message_end");
				},
			),
			{ numRuns: 200 },
		);
	});

	test("WEB-19: tailWindow 边界约束与 intentFromPosition 阈值判定", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 500 }),
				fc.integer({ min: -5, max: 200 }),
				(total, requested) => {
					const win = tailWindow(total, requested);
					expect(win.start).toBeGreaterThanOrEqual(0);
					expect(win.count).toBeGreaterThanOrEqual(0);
					expect(win.count).toBeLessThanOrEqual(total);
					expect(win.start + win.count).toBeLessThanOrEqual(total);
				},
			),
			{ numRuns: 300 },
		);

		expect(intentFromPosition("following", 10, 40)).toBe("following");
		expect(intentFromPosition("following", 500, 40)).toBe("paused");
	});

	test("WEB-20: sanitizeExternalUrl 仅放行 http(s) 且拒绝控制字符与危险协议", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(
						"javascript:alert(1)",
						"data:text/html,hi",
						"vbscript:foo",
						"file:///etc/passwd",
						"http://example.com/\x00bad",
						"not a url",
						"",
					),
					fc.string({ maxLength: 40 }),
				),
				(raw) => {
					const safe = sanitizeExternalUrl(raw);
					if (safe !== null) {
						expect(/^https?:\/\//i.test(safe)).toBe(true);
						expect(/[\x00-\x1f\x7f]/.test(safe)).toBe(false);
					}
				},
			),
			{ numRuns: 300 },
		);
		expect(sanitizeExternalUrl("  https://example.com/path?a=1  ")).toBe("https://example.com/path?a=1");
		const attrs = externalLinkAttributes("https://example.com");
		expect(attrs.target).toBe("_blank");
		expect(attrs.rel).toContain("noopener");
		expect(attrs.rel).toContain("noreferrer");
	});

	test("WEB-22: form-model initialValues/fieldError/serializeForm 不变量", () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z]{2,8}$/),
				fc.stringMatching(/^[a-z0-9]{1,10}$/),
				(name, val) => {
					const form = normalizeForm({
						fields: [
							{ name: `${name}_h`, type: "hidden", defaultValue: "sec" },
							{ name, type: "text", required: true },
						],
					});
					const init = initialValues(form.fields);
					expect(typeof init).toBe("object");
					for (const f of form.fields) {
						if (f.type === "hidden") expect(fieldError(f, "")).toBeUndefined();
					}
					const out = serializeForm(form.fields, { ...init, [name]: val });
					for (const k of Object.keys(out)) {
						expect([name, `${name}_h`]).toContain(k);
					}
				},
			),
			{ numRuns: 200 },
		);
	});
});
