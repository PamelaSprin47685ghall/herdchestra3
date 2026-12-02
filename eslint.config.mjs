// Static Ticket Station and package boundaries. The web application has its own toolchain.
import { dirname, resolve, relative, sep } from "node:path";

const root = import.meta.dirname;
const sync = ["src/station/**/*.mjs", "src/engine.mjs", "host-omp/src/domain/**/*.mjs", "host-omp-ui/src/station/**/*.mjs", "host-omp-ui/src/manager/station.mjs", "host-omp-ui/src/manager/domain/**/*.mjs", "host-omp-ui/src/activation/policy.mjs", "host-omp-ui/src/activation/plan.mjs"];
const domains = ["src/station/domain/**/*.mjs", "host-omp/src/domain/**/*.mjs", "host-omp-ui/src/station/domain/**/*.mjs", "host-omp-ui/src/manager/domain/**/*.mjs"];
const forbidden = ["Date.now", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "process.env", "randomUUID"];
const rules = {
 boundaries: {
  meta: { type: "problem", schema: [], messages: { boundary: "Import crosses an architecture boundary." } },
  create(context) {
   const file = relative(root, context.filename).split(sep).join("/");
   const domain = /(?:^|\/)domain\//.test(file);
   function check(node, spec) {
    if (typeof spec !== "string") return;
    const target = spec.startsWith(".") ? relative(root, resolve(dirname(context.filename), spec)).split(sep).join("/") : spec;
    const inTree = (path, tree) => path === tree || path.startsWith(`${tree}/`);
    const core = inTree(file, "src"), host = inTree(file, "host-omp"), ui = inTree(file, "host-omp-ui");
    const stationFile = path => /(?:^|\/)(?:[^/]*-station|station)\.mjs$/.test(path);
    const sibling = stationFile(file) && stationFile(target) && target !== file;
    const bad = (core && (inTree(target, "host-omp") || inTree(target, "host-omp-ui") || spec.startsWith("@oh-my-pi/") || spec.startsWith("herdchestra3-host-omp"))) ||
      (host && (inTree(target, "src") || inTree(target, "host-omp-ui") || spec.startsWith("herdchestra3-host-omp-ui"))) ||
      (ui && (inTree(target, "src") || inTree(target, "host-omp") || spec === "herdchestra3" || spec.startsWith("herdchestra3/") || spec === "herdchestra3-host-omp" || spec.startsWith("herdchestra3-host-omp/"))) ||
      (domain && (/(^|\/)(tickets|host|activation)(\/|$)/.test(target) || spec === "fs" || spec === "node:fs" || spec.startsWith("fs/") || spec.startsWith("node:fs/"))) ||
      sibling;
    if (bad) context.report({ node, messageId: "boundary" });
   }
   return { ImportDeclaration: n => check(n, n.source.value), ExportNamedDeclaration: n => n.source && check(n, n.source.value), ExportAllDeclaration: n => check(n, n.source.value), ImportExpression: n => check(n, n.source.value) };
  }
 },
 effects: {
  meta: { type: "problem", schema: [], messages: { effect: "Pure domain must not use ambient effects or nondeterminism." } },
  create(context) {
   return {
    MemberExpression(node) {
     const name = node.property.type === "Identifier" && !node.computed ? node.property.name : node.property.value;
     if (node.object.type === "Identifier" && forbidden.includes(`${node.object.name}.${name}`)) context.report({node, messageId:"effect"});
    },
    Identifier(node) {
     if (!forbidden.includes(node.name)) return;
     if (node.parent.type === "MemberExpression" && node.parent.property === node && !node.parent.computed) return;
     if (node.parent.type === "Property" && node.parent.key === node && !node.parent.computed && !node.parent.shorthand) return;
     context.report({node, messageId:"effect"});
    }
   };
  }
 }
};
const plugin = { rules };
export default [
 { ignores: ["node_modules/**", "host-omp/node_modules/**", "host-omp-ui/node_modules/**", "host-omp-ui/web/**", ".kanban/**"] },
 { files: ["src/**/*.mjs", "host-omp/**/*.mjs", "host-omp-ui/**/*.mjs"], plugins: { architecture: plugin }, rules: { "architecture/boundaries": "error" } },
 { files: sync, rules: { "no-dupe-class-members": "error", "no-restricted-syntax": ["error", {selector:"FunctionDeclaration[async=true]", message:"Synchronous layer cannot be async."}, {selector:"FunctionExpression[async=true]", message:"Synchronous layer cannot be async."}, {selector:"ArrowFunctionExpression[async=true]", message:"Synchronous layer cannot be async."}, {selector:"AwaitExpression", message:"Synchronous layer cannot await."}, {selector:"ForOfStatement[await=true]", message:"Synchronous layer cannot await."}] } },
 { files: domains, plugins: { architecture: plugin }, rules: { "architecture/effects": "error" } }
];
