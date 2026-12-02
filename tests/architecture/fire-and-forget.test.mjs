// Result-bearing promises are returned or combined; detached ticket work has a catch-all.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Linter } from "eslint";
import { sourceFiles } from "./fire-and-forget-files.mjs";

function violations(source, { coreTickets = false } = {}) {
 const linter = new Linter();
 const asyncNames = new Set();
 const rule = { meta: {schema:[]}, create(context) { return {
  FunctionDeclaration(node) { if (node.async && node.id) asyncNames.add(node.id.name); },
  VariableDeclarator(node) { if (node.id.type === "Identifier" && node.init?.async) asyncNames.add(node.id.name); },
  CallExpression(node) {
  const callee = node.callee;
  const name = callee.type === "Identifier" ? callee.name : callee.type === "MemberExpression" ? (callee.computed ? callee.property.value : callee.property.name) : null;
  if (!(name && (/Ticket$/.test(name) || (coreTickets && callee.type === "Identifier" && asyncNames.has(name)))) && !(coreTickets && (callee.type === "ArrowFunctionExpression" || callee.type === "FunctionExpression") && callee.async)) return;
  let parent = node.parent;
  while (parent?.type === "ChainExpression") parent = parent.parent;
  while (parent?.type === "MemberExpression" && parent.parent?.type === "CallExpression" && parent.parent.callee === parent) {
   const call = parent.parent;
   const method = parent.computed ? parent.property.value : parent.property.name;
   if (method === "catch" && call.arguments.length > 0) return;
   parent = call.parent;
   while (parent?.type === "ChainExpression") parent = parent.parent;
  }
  if (parent?.type === "ExpressionStatement" || parent?.type === "UnaryExpression") context.report({node, message:"Detached ticket needs catch-all"});
 } }; } };
 return linter.verify(source, [{languageOptions:{ecmaVersion:2024}, plugins:{ratchet:{rules:{detached:rule}}}, rules:{"ratchet/detached":"error"}}]);
}
test("wiring does not discard named ticket promises", () => {
 for (const dir of ["src/engine.mjs", "host-omp/src/activation", "host-omp-ui/src/activation"]) {
  for (const file of sourceFiles(`${import.meta.dir}/../../${dir}`)) expect({file, errors:violations(readFileSync(file,"utf8"))}).toEqual({file, errors:[]});
 }
});
test("core detached coroutines attach a rejection boundary", () => {
 const files = sourceFiles(`${import.meta.dir}/../../src/tickets`);
 expect(files.length).toBeGreaterThan(0);
 for (const file of files) expect({file, errors:violations(readFileSync(file, "utf8"), {coreTickets:true})}).toEqual({file, errors:[]});
 for (const code of [
  "async function execute() { await work(); } function dispatch() { void execute(); }",
  "async function execute() { await work(); } function dispatch() { execute().then(done); }",
  "function dispatch() { void (async () => { await work(); })(); }",
 ]) expect(violations(code, {coreTickets:true}).length).toBeGreaterThan(0);
 for (const code of [
  "async function execute() { await work(); } function dispatch() { void execute().catch(report); }",
  "async function execute() { await work(); } function dispatch() { return execute(); }",
  "async function execute() { await work(); } function dispatch() { return Promise.all([execute()]); }",
 ]) expect(violations(code, {coreTickets:true})).toEqual([]);
});

test("detached ticket fixtures reject uncaught calls and allow returned results", () => {
 for (const code of ["runTicket();", "void runTicket();", "runTicket().then(done);", "runTicket().finally(done);"]) expect(violations(code).length).toBeGreaterThan(0);
 for (const code of ["function f(){ return runTicket(); }", "function f(){ return Promise.all([runTicket()]); }", "runTicket().catch(fail);", "detach(runTicket(), fail);"]) expect(violations(code)).toEqual([]);
});
