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
