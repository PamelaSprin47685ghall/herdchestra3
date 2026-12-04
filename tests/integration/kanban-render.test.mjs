import { expect, mock, test } from "bun:test";
import React from "../../host-omp-ui/web/node_modules/react/index.js";
import { renderToStaticMarkup } from "../../host-omp-ui/web/node_modules/react-dom/server.js";
import { normalizeKanbanBoard } from "../../host-omp-ui/src/station/domain/kanban-model.mjs";

test("board and drawer escape untrusted text", async () => {
  // Replace only the portal shells: Radix portals intentionally emit no content on the server.
  const shell = ({ children }) => React.createElement(React.Fragment, null, children);
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/sheet.tsx", () => ({ Sheet: shell, SheetContent: shell, SheetHeader: shell, SheetTitle: shell, SheetDescription: shell }));
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/scroll-area.tsx", () => ({ ScrollArea: shell }));
  const { KanbanBoard } = await import("../../host-omp-ui/web/src/components/KanbanBoard.tsx");
  const { KanbanCardDrawer } = await import("../../host-omp-ui/web/src/components/KanbanCardDrawer.tsx");
  const payload = '<script>alert(1)</script><svg onload="x"><img onerror="x">';
  const board = normalizeKanbanBoard({ cards: [{ id: "K-001", title: payload, summary: payload, devopsDeliverable: { content: payload, summary: payload, files: [payload] }, qaDeliverable: { content: payload, summary: payload, files: [payload] } }] });
  const html = renderToStaticMarkup(React.createElement(KanbanBoard, { board, logsByCard: {}, onControl() {}, onRequestLog() {} }));
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
  const drawer = renderToStaticMarkup(React.createElement(KanbanCardDrawer, { selected: { kind: "card", card: board.cards[0] }, logs: [], onClose() {}, onCancelCard() {}, onRefreshLog() {} }));
  expect(drawer.match(/&lt;script&gt;/g)?.length).toBeGreaterThanOrEqual(6);
  expect(drawer).toContain("&lt;svg onload=&quot;x&quot;&gt;");
  expect(drawer).toContain("&lt;img onerror=&quot;x&quot;&gt;");
  expect(drawer).not.toContain("<script>");
});

test("unbounded concurrency slots render cleanly: no '/3', '/Infinity', or 'NaN'", async () => {
  const shell = ({ children }) => React.createElement(React.Fragment, null, children);
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/sheet.tsx", () => ({ Sheet: shell, SheetContent: shell, SheetHeader: shell, SheetTitle: shell, SheetDescription: shell }));
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/scroll-area.tsx", () => ({ ScrollArea: shell }));
  const { KanbanBoard } = await import("../../host-omp-ui/web/src/components/KanbanBoard.tsx");

  // Default normalizer is unbounded (Infinity), and persisted JSON null also means unbounded.
  const unbounded = normalizeKanbanBoard({
    cards: Array.from({ length: 5 }, (_, i) => ({ id: `K-00${i}`, column: "in-progress", title: `Card ${i}` })),
    runningCount: 5,
  });
  expect(unbounded.limits.maxConcurrent).toBe(Infinity);
  const html = renderToStaticMarkup(React.createElement(KanbanBoard, { board: unbounded, logsByCard: {}, onControl() {}, onRequestLog() {} }));
  const slotsText = html.replace(/<[^>]+>/g, " ").replace(/<!-- -->/g, " ");
  expect(slotsText).toMatch(/Slots\s+5\s/);
  expect(slotsText).not.toMatch(/Slots\s+5\s*\/3/);
  expect(html).not.toContain("Infinity");
  expect(html).not.toContain("NaN");

  // Persisted board.json round-trips Infinity as null; still unbounded, never NaN.
  const persistedNull = normalizeKanbanBoard({ limits: { maxCards: null, maxRevisions: null, maxConcurrent: null }, runningCount: 4 });
  expect(persistedNull.limits.maxConcurrent).toBe(Infinity);
  expect(persistedNull.limits.maxCards).toBe(Infinity);
  expect(persistedNull.limits.maxRevisions).toBe(Infinity);
  const htmlNull = renderToStaticMarkup(React.createElement(KanbanBoard, { board: persistedNull, logsByCard: {}, onControl() {}, onRequestLog() {} }));
  expect(htmlNull).not.toContain("NaN");
  expect(htmlNull).not.toContain("Infinity");

  // Explicit finite override still renders the cap.
  const capped = normalizeKanbanBoard({ limits: { maxConcurrent: 2 }, runningCount: 2 });
  const htmlCapped = renderToStaticMarkup(React.createElement(KanbanBoard, { board: capped, logsByCard: {}, onControl() {}, onRequestLog() {} }));
  expect(htmlCapped.replace(/<[^>]+>/g, " ")).toMatch(/Slots\s+2\/2/);
});

test("unbounded budget renders cleanly: no '/24', '/Infinity', or 'NaN'; finite cap renders N/M", async () => {
  const shell = ({ children }) => React.createElement(React.Fragment, null, children);
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/sheet.tsx", () => ({ Sheet: shell, SheetContent: shell, SheetHeader: shell, SheetTitle: shell, SheetDescription: shell }));
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/scroll-area.tsx", () => ({ ScrollArea: shell }));
  const { KanbanBoard } = await import("../../host-omp-ui/web/src/components/KanbanBoard.tsx");

  // >24 cards with default unbounded budget: renders plain count, never "/24" or "/Infinity".
  const unbounded = normalizeKanbanBoard({
    cards: Array.from({ length: 30 }, (_, i) => ({ id: `K-0${String(i).padStart(2, "0")}`, column: "todo", title: `Card ${i}` })),
    turnCardsEmitted: 30,
  });
  expect(unbounded.limits.maxCards).toBe(Infinity);
  const html = renderToStaticMarkup(React.createElement(KanbanBoard, { board: unbounded, logsByCard: {}, onControl() {}, onRequestLog() {} }));
  const text = html.replace(/<[^>]+>/g, " ").replace(/<!-- -->/g, " ");
  expect(text).toMatch(/Budget\s+30(?!\s*\/)/);
  expect(text).not.toMatch(/\/24|\/Infinity|NaN/);

  // Explicit finite maxCards still renders N/M.
  const finite = normalizeKanbanBoard({ limits: { maxCards: 40 }, turnCardsEmitted: 30 });
  const htmlFinite = renderToStaticMarkup(React.createElement(KanbanBoard, { board: finite, logsByCard: {}, onControl() {}, onRequestLog() {} }));
  expect(htmlFinite.replace(/<[^>]+>/g, " ").replace(/<!-- -->/g, " ")).toMatch(/Budget\s+30\/40/);
});
