import { expect, mock, test } from "bun:test";
import React from "../../host-omp-ui/web/node_modules/react/index.js";
import { renderToStaticMarkup } from "../../host-omp-ui/web/node_modules/react-dom/server.js";
import { normalizeKanbanBoard } from "../../host-omp-ui/src/station/domain/kanban-model.mjs";

test("F/T/A/W whiteboard and drawer escape untrusted text across all entity types", async () => {
  const shell = ({ children }) => React.createElement(React.Fragment, null, children);
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/sheet.tsx", () => ({
    Sheet: shell,
    SheetContent: shell,
    SheetHeader: shell,
    SheetTitle: shell,
    SheetDescription: shell,
  }));
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/scroll-area.tsx", () => ({ ScrollArea: shell }));
  const { KanbanBoard } = await import("../../host-omp-ui/web/src/components/KanbanBoard.tsx");
  const { KanbanCardDrawer } = await import("../../host-omp-ui/web/src/components/KanbanCardDrawer.tsx");

  const payload = '<script>alert(1)</script><svg onload="x"><img onerror="x">';
  const board = normalizeKanbanBoard({
    facts: [{ id: "F-001", value: payload }],
    todos: [{ id: "T-001", kind: "root", sourceFactId: "F-001", key: payload, value: payload, note: payload, status: "pending" }],
    assumptions: [{ id: "A-001", kind: "side", fromWorkerId: "W-001", key: ["T-001"], value: payload }],
    workers: [{ id: "W-001", status: "running", todos: ["T-001"], model: payload }],
  });

  const html = renderToStaticMarkup(
    React.createElement(KanbanBoard, { board, logsByCard: {}, onControl() {}, onRequestLog() {} }),
  );
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");

  const drawerTodo = renderToStaticMarkup(
    React.createElement(KanbanCardDrawer, {
      selected: { kind: "todo", todo: board.todos[0] },
      logs: [],
      onClose() {},
      onCancelCard() {},
      onRefreshLog() {},
    }),
  );
  expect(drawerTodo).toContain("&lt;script&gt;");
  expect(drawerTodo).toContain("&lt;svg onload=&quot;x&quot;&gt;");
  expect(drawerTodo).toContain("&lt;img onerror=&quot;x&quot;&gt;");
  expect(drawerTodo).not.toContain("<script>");
});

test("unbounded Worker slots and Todo limits render without Infinity or NaN", async () => {
  const shell = ({ children }) => React.createElement(React.Fragment, null, children);
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/sheet.tsx", () => ({
    Sheet: shell,
    SheetContent: shell,
    SheetHeader: shell,
    SheetTitle: shell,
    SheetDescription: shell,
  }));
  mock.module("../../host-omp-ui/web/vendor/deer-flow-src/components/ui/scroll-area.tsx", () => ({ ScrollArea: shell }));
  const { KanbanBoard } = await import("../../host-omp-ui/web/src/components/KanbanBoard.tsx");

  const unbounded = normalizeKanbanBoard({
    limits: { maxTodos: null, maxConcurrent: null },
    workers: Array.from({ length: 5 }, (_, i) => ({ id: `W-00${i + 1}`, status: "running", todos: ["T-001"] })),
    runningCount: 5,
  });
  expect(unbounded.limits.maxConcurrent).toBe(Infinity);
  expect(unbounded.limits.maxTodos).toBe(Infinity);
  const html = renderToStaticMarkup(
    React.createElement(KanbanBoard, { board: unbounded, logsByCard: {}, onControl() {}, onRequestLog() {} }),
  );
  const text = html.replace(/<[^>]+>/g, " ").replace(/<!-- -->/g, " ");
  expect(text).toMatch(/Workers\s+5\s/);
  expect(html).not.toContain("Infinity");
  expect(html).not.toContain("NaN");

  const capped = normalizeKanbanBoard({ limits: { maxConcurrent: 2 }, runningCount: 2 });
  const htmlCapped = renderToStaticMarkup(
    React.createElement(KanbanBoard, { board: capped, logsByCard: {}, onControl() {}, onRequestLog() {} }),
  );
  expect(htmlCapped.replace(/<[^>]+>/g, " ")).toMatch(/Workers\s+2\/2/);
});
