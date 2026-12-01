// Property-based tests for host-omp-ui: protocol-codec, history-page & history-window
// congruence, transcript-model incremental index & range equivalence, snapshot-fit,
// delta-merger conservation, draft-arbiter echo convergence, interaction-race,
// html-form-parser (incl. R-04 XSS guardrail), tool-artistry LCS & artifact chunking,
// meta-normalize, and surface-fence (审计.md §7.1..7.6 & §9).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { collectArtifacts } from "../../host-omp-ui/src/station/domain/artifact-hydration.mjs";
import { createDeltaMerger } from "../../host-omp-ui/src/station/domain/delta-merger.mjs";
import { arbitrateDraft } from "../../host-omp-ui/src/station/domain/draft-arbiter.mjs";
import {
	alignToTurnStart,
	MAX_HISTORY_LIMIT,
	normalizeHistoryLimit,
	planHistoryPage,
} from "../../host-omp-ui/src/station/domain/history-page.mjs";
import { createHistoryWindow } from "../../host-omp-ui/src/station/domain/history-window.mjs";
import {
	buildDefaultFormData,
	parseAskHtmlForm,
	validateFormSubmission,
} from "../../host-omp-ui/src/station/domain/html-form-parser.mjs";
import {
	closeInteraction,
	createInteractionLedger,
	listOpenInteractions,
	openInteraction,
	resolveInteraction,
} from "../../host-omp-ui/src/station/domain/interaction-race.mjs";
import { normalizeMetaPatch } from "../../host-omp-ui/src/station/domain/meta-normalize.mjs";
import {
	parseClientCommand,
	SERVER_FRAMES,
	toServerFrame,
} from "../../host-omp-ui/src/station/domain/protocol-codec.mjs";
import { capMessage, fitSnapshot } from "../../host-omp-ui/src/station/domain/snapshot-fit.mjs";
import { applyTspOpsToDocument, createEmptyDocument } from "../../host-omp-ui/src/station/domain/surface-fence.mjs";
import { computeLineDiff, describeToolCall, stripAnsi } from "../../host-omp-ui/src/station/domain/tool-artistry.mjs";
import {
	applyAgentEvent,
	buildHistoryIndex,
	extendHistoryIndex,
	groupTranscriptForDisplay,
	reconstructRange,
	reconstructTranscriptFromEntries,
} from "../../host-omp-ui/src/station/domain/transcript-model.mjs";

// ---------------------------------------------------------------------------
// 7.1 Protocol codec (UI-P-1 .. UI-P-4)
// ---------------------------------------------------------------------------
describe("host-omp-ui/protocol-codec — 信任边界帧编解码 (UI-P-1..4)", () => {
	test("UI-P-1..4: parseClientCommand 总函数永不抛，未知字段保留，toServerFrame 形状守恒", () => {
		fc.assert(
			fc.property(fc.oneof(fc.string({ maxLength: 60 }), fc.anything()), (raw) => {
				const res = parseClientCommand(raw);
				expect(typeof res.ok).toBe("boolean");
				if (!res.ok) {
					expect(typeof res.code).toBe("string");
				}
			}),
			{ numRuns: 400 },
		);

		// Extra keys preserved in payload
		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 20 }),
				fc.integer(),
				(text, extraVal) => {
					const raw = JSON.stringify({ type: "composer.submit", text, customExtra: extraVal });
					const parsed = parseClientCommand(raw);
					expect(parsed.ok).toBe(true);
					expect(parsed.type).toBe("composer.submit");
					expect(parsed.payload.customExtra).toBe(extraVal);
				},
			),
			{ numRuns: 200 },
		);

		// toServerFrame shape preservation
		const frame = toServerFrame({ type: "interaction.open", payload: { id: "req-1", kind: "confirm" } });
		expect(frame.type).toBe("interaction.open");
		expect(frame.request?.id ?? frame.id).toBe("req-1");
	});

	test("UI-P-1..4 (kanban): kanban.control / kanban.card_log 客户端帧与 kanban.update 服务端帧词汇", () => {
		// Every kanban client frame the web UI dispatches parses, and its required
		// discriminator is enforced exactly like every other client frame.
		fc.assert(
			fc.property(
				fc.constantFrom("pause", "resume", "stop", "clear"),
				fc.integer({ min: 0, max: 1_000_000 }),
				(action, extra) => {
					const parsed = parseClientCommand(JSON.stringify({ type: "kanban.control", action, extra }));
					expect(parsed.ok).toBe(true);
					expect(parsed.type).toBe("kanban.control");
					expect(parsed.payload.action).toBe(action);
					expect(parsed.payload.extra).toBe(extra);
					expect(parsed.payload.type).toBeUndefined();
				},
			),
			{ numRuns: 100 },
		);

		expect(parseClientCommand({ type: "kanban.control" })).toEqual({ ok: false, code: "invalid_payload" });
		expect(parseClientCommand({ type: "kanban.control", action: "" })).toEqual({
			ok: false,
			code: "invalid_payload",
		});

		fc.assert(
			fc.property(fc.stringMatching(/^K-\d{1,4}$/), (cardId) => {
				const parsed = parseClientCommand(JSON.stringify({ type: "kanban.card_log", cardId, requestId: "r" }));
				expect(parsed.ok).toBe(true);
				expect(parsed.payload.cardId).toBe(cardId);
			}),
			{ numRuns: 100 },
		);
		expect(parseClientCommand({ type: "kanban.card_log" })).toEqual({ ok: false, code: "invalid_payload" });

		// kanban.update is server -> browser only; the browser may never send it.
		expect(parseClientCommand({ type: "kanban.update", board: {} })).toEqual({ ok: false, code: "unknown_type" });
		expect(SERVER_FRAMES.has("kanban.update")).toBe(true);
		expect(SERVER_FRAMES.has("kanban.control")).toBe(false);
		expect(SERVER_FRAMES.has("kanban.card_log")).toBe(false);

		// The frame itself round-trips its board verbatim through toServerFrame.
		const board = { revision: 7, cards: [{ id: "K-1", column: "todo" }] };
		expect(toServerFrame({ type: "kanban.update", payload: { board } })).toEqual({
			type: "kanban.update",
			board,
		});
	});
});

// ---------------------------------------------------------------------------
// 7.2 History window, paging & transcript congruence (UI-H-1 .. UI-H-8)
// ---------------------------------------------------------------------------
describe("host-omp-ui — 历史窗口、分页与重建同余 (UI-H-1..8)", () => {
	test("UI-H-1 & UI-H-2 & UI-H-3: normalizeHistoryLimit / planHistoryPage / alignToTurnStart", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.integer({ min: -10, max: 500 }),
					fc.constantFrom(undefined, null, NaN, Infinity, 1.5, "abc"),
				),
				(lim) => {
					const norm = normalizeHistoryLimit(lim);
					if (lim === undefined) {
						expect(norm).toBe(50);
					} else if (typeof lim === "number" && Number.isInteger(lim) && lim > 0) {
						expect(norm).toBe(Math.min(lim, MAX_HISTORY_LIMIT));
					} else {
						expect(norm).toBeNull();
					}
				},
			),
			{ numRuns: 300 },
		);

		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 30 }),
				fc.integer({ min: 1, max: 15 }),
				(count, limit) => {
					const messages = Array.from({ length: count }, (_, i) => ({
						id: `m${i}`,
						role: i % 2 === 0 ? "user" : "assistant",
						content: `text-${i}`,
					}));
					const cursorIdx = Math.floor(count / 2);
					const page = planHistoryPage({ messages, before: `m${cursorIdx}`, limit });
					expect(page.ok).toBe(true);
					// Cursor itself must not be included
					expect(page.messages.some((m) => m.id === `m${cursorIdx}`)).toBe(false);
					expect(page.messages.length).toBeLessThanOrEqual(limit);
					// Aligning on a real user message is a fixed point
					const userIdx = 0;
					expect(alignToTurnStart(messages, userIdx)).toBe(userIdx);
				},
			),
			{ numRuns: 250 },
		);

		// Invalid limit checked before stale cursor
		const bad = planHistoryPage({ messages: [], before: "missing", limit: -5 });
		expect(bad.ok).toBe(false);
		expect(bad.code).toBe("invalid_limit");
	});

	test("UI-H-4 & UI-H-5 & UI-H-6 (皇冠级): extendHistoryIndex ≡ buildHistoryIndex 且 reconstructRange ≡ 全量切片", () => {
		const entryArb = fc.array(
			fc.record({
				role: fc.constantFrom("user", "assistant"),
				text: fc.string({ minLength: 1, maxLength: 25 }),
			}),
			{ minLength: 2, maxLength: 20 },
		);

		fc.assert(
			fc.property(entryArb, fc.integer({ min: 1, max: 10 }), (specs, splitAt) => {
				const entries = specs.map((s, i) => ({
					id: `e${i}`,
					type: "message",
					timestamp: 1000 + i,
					message:
						s.role === "user"
							? { role: "user", content: s.text }
							: { role: "assistant", content: [{ type: "text", text: s.text }] },
				}));
				const cut = Math.min(splitAt, entries.length - 1);

				// UI-H-5: incremental extendHistoryIndex equals full buildHistoryIndex
				const baseIdx = buildHistoryIndex(entries.slice(0, cut));
				const extended = extendHistoryIndex(baseIdx, entries);
				const fullIdx = buildHistoryIndex(entries);
				expect(extended.entryOfMessage.length).toBe(fullIdx.entryOfMessage.length);
				expect([...extended.idIndex.entries()]).toEqual([...fullIdx.idIndex.entries()]);
				expect(extended.entryOfMessage).toEqual(fullIdx.entryOfMessage);

				// UI-H-6: reconstructRange(from, to) === fullReconstruction.slice(from, to)
				const fullMsgs = reconstructTranscriptFromEntries(entries);
				const from = Math.floor(fullMsgs.length / 3);
				const to = Math.max(from, Math.floor((fullMsgs.length * 2) / 3));
				const ranged = reconstructRange(entries, from, to, fullIdx);
				expect(ranged).toEqual(fullMsgs.slice(from, to));

				// UI-H-4: history window range congruence
				const hw = createHistoryWindow(
					{ history: { entries }, messages: [], historyBase: 0 },
					{ windowSize: 6 },
				);
				expect(hw.total()).toBe(fullMsgs.length);
				expect(hw.range(from, to)).toEqual(fullMsgs.slice(from, to));
			}),
			{ numRuns: 200 },
		);
	});

	test("UI-H-7 & UI-H-8: capMessage 幂等引用稳定；fitSnapshot 必终止且满足 8MB 或收缩底线", () => {
		const msg = { id: "m1", role: "user", blocks: [{ type: "text", text: "a".repeat(200) }] };
		const c1 = capMessage(msg);
		const c2 = capMessage(c1);
		expect(c2).toEqual(c1);

		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 12 }),
				fc.integer({ min: 100, max: 1000 }),
				(n, len) => {
					const doc = {
						messages: Array.from({ length: n }, (_, i) => ({
							id: `m${i}`,
							role: "user",
							blocks: [{ type: "text", text: "x".repeat(len) }],
						})),
						toolExecutions: {},
						artifacts: [],
						hasMore: false,
					};
					const fitted = fitSnapshot(doc);
					expect(fitted.messages.length).toBeLessThanOrEqual(doc.messages.length);
					// Suffix preservation
					const tailStart = doc.messages.length - fitted.messages.length;
					expect(fitted.messages.map((m) => m.id)).toEqual(
						doc.messages.slice(tailStart).map((m) => m.id),
					);
					if (fitted.messages.length < doc.messages.length) {
						expect(fitted.hasMore).toBe(true);
					}
				},
			),
			{ numRuns: 150 },
		);
	});
});

// ---------------------------------------------------------------------------
// 7.3 Streaming delta-merger, draft-arbiter, interaction-race, display grouping (UI-S-1..10)
// ---------------------------------------------------------------------------
describe("host-omp-ui — 流式合并、草稿回声收敛与交互仲裁 (UI-S-1..10)", () => {
	test("UI-S-1..4 (皇冠级): delta-merger 字符总量守恒、零丢失、零乱序、flush 幂等", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						fc.record({
							type: fc.constant("transcript.delta"),
							kind: fc.constantFrom("text_delta", "thinking_delta"),
							messageId: fc.constantFrom("m1", "m2"),
							blockIndex: fc.constantFrom(0, 1),
							delta: fc.string({ minLength: 1, maxLength: 15 }),
						}),
						fc.record({
							type: fc.constant("meta.update"),
							value: fc.integer({ min: 0, max: 10 }),
						}),
					),
					{ minLength: 1, maxLength: 30 },
				),
				(frames) => {
					const emitted = [];
					const pendingTimers = [];
					const merger = createDeltaMerger(
						(f) => emitted.push(f),
						(run) => {
							pendingTimers.push(run);
							return pendingTimers.length;
						},
					);

					let seq = 0;
					for (const f of frames) {
						merger.push({ ...f, seq: ++seq });
					}
					merger.flush();
					const countAfterFlush = emitted.length;
					// UI-S-3: second flush is a no-op
					merger.flush();
					expect(emitted.length).toBe(countAfterFlush);

					// Character conservation per (kind, messageId, blockIndex)
					const expectedByGroup = new Map();
					for (const f of frames) {
						if (f.type === "transcript.delta") {
							const k = `${f.kind}|${f.messageId}|${f.blockIndex}`;
							expectedByGroup.set(k, (expectedByGroup.get(k) ?? "") + f.delta);
						}
					}
					const actualByGroup = new Map();
					for (const f of emitted) {
						if (f.type === "transcript.delta") {
							const k = `${f.kind}|${f.messageId}|${f.blockIndex}`;
							actualByGroup.set(k, (actualByGroup.get(k) ?? "") + f.delta);
						}
					}
					expect([...actualByGroup.entries()].sort()).toEqual([...expectedByGroup.entries()].sort());

					// Sequence numbers never decrease
					for (let i = 1; i < emitted.length; i++) {
						expect(emitted[i].seq).toBeGreaterThanOrEqual(emitted[i - 1].seq);
					}
				},
			),
			{ numRuns: 300 },
		);
	});

	test("UI-S-5 & UI-S-7 & UI-S-8: applyAgentEvent 文本累积保真、message_end upsert 幂等与分组守恒", () => {
		fc.assert(
			fc.property(
				fc.array(fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/), { minLength: 1, maxLength: 10 }),
				(chunks) => {
					let state = { messages: [], streaming: null };
					state = applyAgentEvent(state, {
						type: "message_start",
						message: { id: "a1", role: "assistant", content: [] },
					});
					for (const ch of chunks) {
						state = applyAgentEvent(state, {
							type: "message_update",
							assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: ch },
						});
					}
					const text = state.streaming?.blocks?.[0]?.text ?? "";
					expect(text).toBe(chunks.join(""));

					// message_end upsert idempotence
					const endEv = {
						type: "message_end",
						message: { id: "a1", role: "assistant", content: [{ type: "text", text }] },
					};
					state = applyAgentEvent(state, endEv);
					const lenOnce = state.messages.length;
					state = applyAgentEvent(state, endEv);
					expect(state.messages.length).toBe(lenOnce);

					const groups = groupTranscriptForDisplay(state.messages);
					expect(groups.length).toBeGreaterThanOrEqual(1);
				},
			),
			{ numRuns: 200 },
		);
	});

	test("UI-S-9: draft-arbiter 回声检测 A -> B -> A 收敛且 trail <= 8", () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 20 }),
				fc.string({ minLength: 1, maxLength: 20 }),
				(a, b) => {
					fc.pre(a !== b);
					let st = { rev: 0, text: "", trail: [] };
					// TUI sets A
					const r1 = arbitrateDraft(st, { origin: "tui", text: a });
					expect(r1.kind).toBe("accept");
					st = { rev: r1.rev, text: a, trail: r1.trail };
					// Web sets B
					const r2 = arbitrateDraft(st, { origin: "web", text: b });
					expect(r2.kind).toBe("accept");
					st = { rev: r2.rev, text: b, trail: r2.trail };
					// Stale echo of A from TUI must be suppressed (rev unchanged)
					const revBefore = st.rev;
					const r3 = arbitrateDraft(st, { origin: "tui", text: a });
					expect(r3.kind).not.toBe("accept");
					expect(r3.rev).toBe(revBefore);
					expect(r3.trail.length).toBeLessThanOrEqual(8);
				},
			),
			{ numRuns: 300 },
		);
	});

	test("UI-S-10: interaction-race 先答者赢，每个 id 生命周期至多一次 accepted:true (fc.commands)", () => {
		const idArb = fc.constantFrom("i1", "i2", "i3");
		const cmdArb = fc.commands(
			[
				idArb.map((id) => ({
					check: () => true,
					run(m, r) {
						const res = openInteraction(r, { id, kind: "confirm" });
						if (m.open.has(id)) {
							expect(res.ok).toBe(false);
							expect(res.code).toBe("already_open");
						} else {
							expect(res.ok).toBe(true);
							m.open.add(id);
							m.settled.delete(id);
						}
					},
					toString: () => `open(${id})`,
				})),
				fc.tuple(idArb, fc.constantFrom("web", "tui")).map(([id, src]) => ({
					check: () => true,
					run(m, r) {
						const res = resolveInteraction(r, id, src, true);
						if (!m.open.has(id)) {
							expect(Boolean(res.accepted)).toBe(false);
						} else if (m.settled.has(id)) {
							expect(Boolean(res.accepted)).toBe(false);
							expect(res.code).toBe("already_settled");
						} else {
							expect(res.accepted).toBe(true);
							m.settled.add(id);
						}
					},
					toString: () => `resolve(${id}, ${src})`,
				})),
				idArb.map((id) => ({
					check: () => true,
					run(m, r) {
						closeInteraction(r, id);
						m.open.delete(id);
						m.settled.delete(id);
					},
					toString: () => `close(${id})`,
				})),
			],
			{ maxCommands: 30 },
		);

		fc.assert(
			fc.property(cmdArb, (cmds) => {
				const ledger = createInteractionLedger();
				const model = { open: new Set(), settled: new Set() };
				fc.modelRun(() => ({ model, real: ledger }), cmds);
				const openList = listOpenInteractions(ledger).map((x) => x.id).sort();
				const expected = [...model.open].filter((id) => !model.settled.has(id)).sort();
				expect(openList).toEqual(expected);
			}),
			{ numRuns: 200 },
		);
	});
});

// ---------------------------------------------------------------------------
// 7.4 & 7.5 Surface tree, HTML form parser (incl. R-04), Tool artistry & Artifacts (UI-F-1..7, UI-R-1..7)
// ---------------------------------------------------------------------------
describe("host-omp-ui — 表面树、HTML 表单安全与工具渲染 (UI-F-1..7, UI-R-1..7)", () => {
	test("UI-F-2 & UI-F-3: surface-fence 元组形与对象形等价，splice 与字符串切片同余", () => {
		fc.assert(
			fc.property(
				fc.string({ maxLength: 20 }),
				fc.string({ maxLength: 10 }),
				fc.integer({ min: -5, max: 25 }),
				fc.integer({ min: 0, max: 10 }),
				(init, insert, at, remove) => {
					const dTuple = createEmptyDocument();
					const dObj = createEmptyDocument();
					const node = { kind: "text", text: init };

					const resTuple = applyTspOpsToDocument(dTuple, [
						["add", "n1", "root", null, node],
						["splice", "n1", at, remove, insert],
					]);
					const resObj = applyTspOpsToDocument(dObj, [
						{ op: "add", id: "n1", parent: "root", before: null, node },
						{ op: "splice", id: "n1", at, remove, text: insert },
					]);

					expect(resTuple).toEqual(resObj);
				},
			),
			{ numRuns: 250 },
		);
	});

	test("UI-F-4 (含 R-04 护栏) & UI-F-5 & UI-F-6: parseAskHtmlForm 总函数、反向生成必过、R-04 重组绕过护栏", () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 80 }), (html) => {
				const parsed = parseAskHtmlForm(html);
				expect(Array.isArray(parsed.fields)).toBe(true);
				const names = parsed.fields.map((f) => f.name);
				expect(new Set(names).size).toBe(names.length);
			}),
			{ numRuns: 250 },
		);

		// UI-F-6: reverse-generated valid submission always passes validateFormSubmission
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z]{2,8}$/),
				fc.stringMatching(/^[a-z0-9]{1,12}$/),
				(fieldName, val) => {
					const html = `<form><input name="${fieldName}" type="text" required /></form>`;
					const parsed = parseAskHtmlForm(html);
					const defaults = buildDefaultFormData(parsed);
					const ok = validateFormSubmission(parsed, { ...defaults, [fieldName]: val });
					expect(ok.ok).toBe(true);

					// Unknown field must be rejected
					const unknown = validateFormSubmission(parsed, {
						[fieldName]: val,
						[`__extra_${fieldName}`]: "x",
					});
					expect(unknown.ok).toBe(false);
				},
			),
			{ numRuns: 200 },
		);

		// R-04 guardrail: a nested payload recombines into "<script>" after one
		// pass, so the sanitizer must reach a fixed point and the parsed model
		// must never carry a dangerous tag, handler attribute, or scheme.
		const dangerousTag = /<\s*(?:script|style|iframe|object|embed|frame|applet|base|meta|link)\b/i;
		const scheme = /(?:javascript|vbscript|data)\s*:/i;
		const handler = /\son[a-z]+\s*=/i;
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(
						"<form><label><scr<script>ipt>alert(1)</script></label></form>",
						"<scr<script></script>ipt>alert(1)</scr<script></script>ipt>",
						'<img src=x ononerror=error=alert(1)>',
						'<a href="javajavascript:script:alert(1)">x</a>',
						'<a href="vbscript:msgbox(1)">x</a>',
						'<a href="data:text/html,<script>alert(1)</script>">x</a>',
						"<ScRiPt>alert(1)</sCrIpT>",
						"<iframe src=//evil.example></iframe>",
						"<!--<script>alert(1)</script>--><p>after</p>",
						"&lt;script&gt;alert(1)&lt;/script&gt;",
						"<style>body{background:url(javascript:alert(1))}</style>",
					),
					// Hostile nesting built from the same primitives, at arbitrary depth.
					fc
						.record({
							depth: fc.integer({ min: 1, max: 6 }),
							tag: fc.constantFrom("script", "style", "iframe", "object", "embed"),
							attr: fc.constantFrom("onerror", "ononerror", "onload", "ONFOCUS"),
							proto: fc.constantFrom(
								"javascript:",
								"javajavascript:script:",
								"vbscript:",
								"data:text/html,",
							),
						})
						.map(({ depth, tag, attr, proto }) => {
							const split = Math.ceil(tag.length / 2);
							const head = tag.slice(0, split);
							const tail = tag.slice(split);
							// Each pass removes one layer; the sanitizer must remove them all.
							const nested = `${"<scr".repeat(depth)}ipt>alert(1)</script>${"</scr".repeat(depth)}ipt>`;
							return `<p><${head}${tail} ${attr}="${proto}alert(1)">${nested}</${head}${tail}></p><${tag}>x</${tag}>`;
						}),
				),
				(html) => {
					const serialized = JSON.stringify(parseAskHtmlForm(html));
					expect({ html, match: serialized.match(dangerousTag) }).toEqual({ html, match: null });
					expect({ html, match: serialized.match(scheme) }).toEqual({ html, match: null });
					expect({ html, match: serialized.match(handler) }).toEqual({ html, match: null });
				},
			),
			{ numRuns: 200 },
		);

		const nested = parseAskHtmlForm("<form><label><scr<script>ipt>alert(1)</script></label></form>");
		expect(Array.isArray(nested.contexts)).toBe(true);
		expect(JSON.stringify(nested)).not.toMatch(dangerousTag);
		expect(JSON.stringify(nested)).not.toMatch(scheme);
	});

	test("UI-F-7: computeLineDiff LCS 守恒与对称性", () => {
		const textArb = fc
			.array(fc.constantFrom("a", "b", "c", "d", "e"), { maxLength: 10 })
			.map((lines) => lines.join("\n"));

		fc.assert(
			fc.property(textArb, textArb, (a, b) => {
				const selfDiff = computeLineDiff(a, a);
				expect(selfDiff.added).toBe(0);
				expect(selfDiff.removed).toBe(0);

				const ab = computeLineDiff(a, b);
				const ba = computeLineDiff(b, a);
				expect(ab.added).toBe(ba.removed);
				expect(ab.removed).toBe(ba.added);
			}),
			{ numRuns: 300 },
		);
	});

	test("UI-R-1 & UI-R-3 & UI-R-4 & UI-R-7: describeToolCall 封闭词表、stripAnsi 幂等、normalizeMetaPatch 幂等、collectArtifacts 分块无关", () => {
		const validKinds = new Set([
			"read", "write", "edit", "bash", "eval", "search", "web", "task", "todo", "ask", "generic",
		]);
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom("read", "write", "edit", "bash", "js", "grep", "find", "todo", "ask"),
					fc.string({ minLength: 1, maxLength: 12 }),
				),
				fc.boolean(),
				(name, isError) => {
					const desc = describeToolCall({ name, arguments: {} }, { isError, content: [] });
					expect(validKinds.has(desc.kind)).toBe(true);
					expect(desc.isError).toBe(isError);
				},
			),
			{ numRuns: 250 },
		);

		// stripAnsi idempotent & no ESC residue
		fc.assert(
			fc.property(fc.string({ maxLength: 40 }), (s) => {
				const colored = `\x1b[31m${s}\x1b[0m`;
				const clean = stripAnsi(colored);
				expect(clean.includes("\x1b")).toBe(false);
				expect(stripAnsi(clean)).toBe(clean);
			}),
			{ numRuns: 200 },
		);

		// scope_fork card summarizes entry.occam on one line, skipping leading SEQ/PAR/ALT/IF
		const forkCard = describeToolCall(
			{
				name: "scope_fork",
				args: {
					forks: [
						{
							path: "reviewer.gate",
							occam: "SEQ\n  PAR\n    read src/a.mjs\n    run tests\n  return verdict",
						},
						{ path: "editor.ui", occam: "patch button" },
						{ path: "inspector.empty" },
					],
				},
			},
			{ isError: false, content: [{ type: "text", text: "scope_fork processed." }] },
		);
		expect(forkCard.kind).toBe("task");
		expect(forkCard.prompt.split("\n")).toEqual([
			"reviewer.gate — read src/a.mjs · run tests · return verdict",
			"editor.ui — patch button",
			"inspector.empty",
		]);

		// normalizeMetaPatch idempotent & splits provider/model
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z]{2,8}$/),
				fc.stringMatching(/^[a-z0-9-]{2,10}$/),
				fc.constantFrom("low", "medium", "high"),
				(prov, id, level) => {
					const once = normalizeMetaPatch({ model: `${prov}/${id}`, level });
					const twice = normalizeMetaPatch(once);
					expect(twice).toEqual(once);
					expect(once.model).toEqual({ provider: prov, id });
					expect(once.thinkingLevel).toBe(level);
					expect("level" in once).toBe(false);
				},
			),
			{ numRuns: 200 },
		);

		// UI-R-7: collectArtifacts chunk-size invariance (chunk = 1, 3, 256 produce identical result)
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						tool: fc.constantFrom("read", "write", "edit", "bash"),
						path: fc.constantFrom("src/a.mjs", "src/b.mjs", "src/c.mjs"),
					}),
					{ minLength: 1, maxLength: 12 },
				),
				(calls) => {
					const entries = calls.map((c, i) => ({
						id: `e${i}`,
						type: "message",
						timestamp: 1000 + i,
						message: {
							role: "assistant",
							content: [
								{
									type: "toolCall",
									id: `tc${i}`,
									name: c.tool,
									arguments: { path: c.path },
								},
							],
						},
					}));
					const index = buildHistoryIndex(entries);
					const c1 = collectArtifacts({ entries, index, chunk: 1 });
					const c3 = collectArtifacts({ entries, index, chunk: 3 });
					const c256 = collectArtifacts({ entries, index, chunk: 256 });
					expect(c1).toEqual(c256);
					expect(c3).toEqual(c256);
				},
			),
			{ numRuns: 150 },
		);
	});
});
