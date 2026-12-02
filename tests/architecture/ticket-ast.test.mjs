// AST ratchets for ticket entrypoints, scheduling state and detached promises.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Linter } from "eslint";
import { sourceFiles } from "./fire-and-forget-files.mjs";

const linter = new Linter();
const rule = {
 meta: { schema: [] },
 create(context) {
  const stack = [];
  const report = (node, message) => context.report({node, message});
  const memberName = node => node?.type === "MemberExpression" ? (node.computed ? node.property.value : node.property.name) : null;
  return {
   ":function"(node) { stack.push(node); },
   ":function:exit"() { stack.pop(); },
   CallExpression(node) {
    const name = memberName(node.callee);
    if (context.settings.ticket && /^on[A-Z]/.test(name ?? "")) report(node, "Ticket calls event entrypoint");
    const callee = node.callee;
    const isTicket = (callee.type === "Identifier" && /Ticket$/.test(callee.name)) || (name && /Ticket$/.test(name));
    if (!isTicket || context.settings.ticket) return;
    let parent = node.parent;
    while (parent?.type === "ChainExpression") parent = parent.parent;
    if (parent?.type === "AwaitExpression" || parent?.type === "ReturnStatement" || (parent?.type === "ArrowFunctionExpression" && parent.body === node)) return;
    if (parent?.type === "ArrayExpression" && parent.parent?.type === "CallExpression" && memberName(parent.parent.callee) === "all" && parent.parent.callee.object.name === "Promise") return;
    if (parent?.type === "CallExpression" && parent.callee.type === "Identifier" && parent.callee.name === "detach") return;
    if (parent?.type === "MemberExpression" && memberName(parent) === "catch" && parent.parent?.type === "CallExpression" && parent.parent.arguments.length) return;
    if (parent?.type === "ExpressionStatement" || parent?.type === "UnaryExpression") report(node, "Detached ticket lacks catch-all");
   },
   VariableDeclarator(node) {
    if (!context.settings.coreTicket || stack.length > 1 || stack[0]?.async || !node.init) return;
    if (node.parent.kind !== "const") report(node, "Persistent mutable binding in ticket factory");
    if (node.init.type === "NewExpression" && ["Map", "Set", "WeakMap", "WeakSet"].includes(node.init.callee.name)) report(node, "Persistent scheduling collection in ticket factory");
    if (node.init.type === "ArrayExpression" || node.init.type === "ObjectExpression") report(node, "Persistent mutable state in ticket factory");
   }
  };
 }
};
function violations(source, settings = {}) {
 return linter.verify(source, [{ languageOptions: {ecmaVersion: 2024, sourceType: "module"}, plugins: {ratchet:{rules:{ticket:rule}}}, settings, rules:{"ratchet/ticket":"error"} }]);
}
const ticketDirs = ["src/tickets", "host-omp-ui/src/host/tickets", "host-omp-ui/src/manager/tickets"];
test("ticket modules do not invoke event entrypoints or own scheduling collections", () => {
 for (const dir of ticketDirs) {
  const files = sourceFiles(`${import.meta.dir}/../../${dir}`);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect({file, errors: violations(readFileSync(file, "utf8"), {ticket:true, coreTicket:dir === "src/tickets"})}).toEqual({file, errors:[]});
 }
});
test("adversarial AST ticket and promise fixtures", () => {
 for (const code of ["station.onStart()", "station['onStop']()", "function factory(){ const pending = new Map(); return async () => pending.clear(); }"]) expect(violations(code,{ticket:true, coreTicket:true}).length).toBeGreaterThan(0);
 for (const code of ["runTicket();", "void runTicket();"]) expect(violations(code).length).toBeGreaterThan(0);
 for (const code of ["function f(){ return runTicket(); }", "function f(){ return Promise.all([runTicket()]); }", "runTicket().catch(error => report(error));", "detach(runTicket(), fail);"]) expect(violations(code)).toEqual([]);
});
