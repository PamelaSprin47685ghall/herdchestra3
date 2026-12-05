#!/usr/bin/env bun
/**
 * FOR DEV ONLY: publish this working tree to the ~/public sync drive, then
 * point this workstation's OMP plugin path at the published copy.
 *
 *   source   this repository
 *   publish  ~/public/herdchestra3                       (--publish-dir, HERDCHESTRA_PUBLISH_DIR)
 *   install  ~/.omp/plugins/node_modules/herdchestra3    (--link-path, --no-link)
 *            (a symlink at the publish directory)
 *
 *   bun run sync:dev                 publish, ensure the link, verify fingerprints
 *   bun run sync:dev -- --check      report drift and link state; write nothing
 *
 * The published tree carries the three packages (core, host-omp, host-omp-ui)
 * and nothing else; tests, scripts, and .git stay out. The extension packages
 * import the core by the package name `herdchestra3`, so the publish carries
 * relative links that resolve that name from either package root:
 *
 *   node_modules/herdchestra3             -> ..
 *   host-omp/node_modules/herdchestra3    -> ../..
 *
 * The publish path must be a real directory that is neither inside this tree
 * nor an ancestor of it, and the install path must be a symlink (a real
 * directory there is a host-owned install and is refused, not replaced).
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path, { dirname, join, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);

function option(name) {
  const index = argv.indexOf(name);
  if (index >= 0) {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      console.error(`sync-dev: ${name} needs a value`);
      process.exit(2);
    }
    return value;
  }
  const prefixed = argv.find((arg) => arg.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : undefined;
}

const checkOnly = argv.includes("--check");
const noLink = argv.includes("--no-link");
const PUBLISH_DIR = resolve(
  option("--publish-dir") ?? process.env.HERDCHESTRA_PUBLISH_DIR ?? path.join(os.homedir(), "public", "herdchestra3"),
);
const LINK_PATH = resolve(
  option("--link-path") ?? path.join(os.homedir(), ".omp", "plugins", "node_modules", "herdchestra3"),
);

/**
 * One publish unit: directories and files copied from `source` to
 * `PUBLISH_DIR/dest`, plus the package.json sanitized at that dest.
 * `requiredDirs` fail the publish when absent (a build was not run).
 */
const UNITS = [
  {
    name: "core",
    source: ROOT,
    dest: "",
    dirs: ["src"],
    files: ["README.md", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES"],
    stripPackageKeys: ["devDependencies", "scripts", "repository", "keywords"],
  },
  {
    name: "host-omp",
    source: join(ROOT, "host-omp"),
    dest: "host-omp",
    dirs: ["src"],
    stripPackageKeys: ["repository", "keywords"],
  },
  {
    name: "host-omp-ui",
    source: join(ROOT, "host-omp-ui"),
    dest: "host-omp-ui",
    dirs: ["src", "shared", "assets", "web/dist"],
    requiredDirs: ["web/dist"],
    stripPackageKeys: ["repository", "keywords", "scripts"],
  },
];

/** Relative package-name links inside the publish directory. */
const LINKS = [
  { path: "node_modules/herdchestra3", target: ".." },
  { path: "host-omp/node_modules/herdchestra3", target: "../.." },
];

/** Facts the published build must carry. Any miss means stale code shipped. */
const FINGERPRINTS = [
  { file: "src/index.mjs", needle: "createEngine", min: 1 },
  { file: "src/tickets/worker-ticket.mjs", needle: "host.task.run", min: 1 },
  { file: "src/tickets/worker-ticket.mjs", needle: "CARD_TIMEOUT", min: 0, max: 0 },
  { file: "host-omp/src/host/task-runner.mjs", needle: "resolvedModel", min: 1 },
  { file: "host-omp/src/host/task-runner.mjs", needle: "timeoutMs", min: 0, max: 0 },
  { file: "host-omp/src/host/task-runner.mjs", needle: "goalRuntime", min: 0, max: 0 },
];

/** Facts about the working tree itself, which a published copy cannot carry. */
const TREE_FINGERPRINTS = [
  { file: "host-omp/src/host/task-runner.mjs", needle: "resolvedModel", min: 1 },
];

function filesUnder(base, dir) {
  const found = [];
  for (const entry of readdirSync(join(base, dir), { withFileTypes: true })) {
    const rel = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(base, rel));
    else if (entry.isFile()) found.push(rel);
    else console.warn(`sync-dev: skipping unsupported entry ${rel}`);
  }
  return found;
}

const sourcePathOf = (unit, rel) => join(unit.source, rel);
const destPathOf = (unit, rel) => join(PUBLISH_DIR, unit.dest, rel);

/** The sanitized package.json the publish must carry. */
function expectedPackageJson(unit) {
  const source = JSON.parse(readFileSync(join(unit.source, "package.json"), "utf8"));
  for (const key of unit.stripPackageKeys) delete source[key];
  return `${JSON.stringify(source, null, "\t")}\n`;
}

function identical(src, dest) {
  try {
    return readFileSync(src).equals(readFileSync(dest));
  } catch {
    return false;
  }
}

/** Every file the publish is missing or has stale: `{ unit, rel, content? }`. */
function collectDrift() {
  const drift = [];
  for (const unit of UNITS) {
    for (const dir of unit.dirs) {
      const abs = join(unit.source, dir);
      if (!existsSync(abs)) {
        if ((unit.requiredDirs ?? []).includes(dir)) {
          throw new Error(`missing ${abs}; run: bun run build:ui`);
        }
        continue;
      }
      for (const rel of filesUnder(unit.source, dir)) {
        if (!identical(sourcePathOf(unit, rel), destPathOf(unit, rel))) drift.push({ unit, rel });
      }
    }
    for (const rel of unit.files ?? []) {
      if (!existsSync(sourcePathOf(unit, rel))) continue;
      if (!identical(sourcePathOf(unit, rel), destPathOf(unit, rel))) drift.push({ unit, rel });
    }
    const expected = expectedPackageJson(unit);
    const dest = join(PUBLISH_DIR, unit.dest, "package.json");
    if (!existsSync(dest) || readFileSync(dest, "utf8") !== expected) {
      drift.push({ unit, rel: "package.json", content: expected });
    }
  }
  return drift;
}

/** Files the publish carries that the source no longer ships. */
function extraUnder() {
  const extra = [];
  for (const unit of UNITS) {
    for (const dir of unit.dirs) {
      if (!existsSync(join(PUBLISH_DIR, unit.dest, dir))) continue;
      for (const rel of filesUnder(join(PUBLISH_DIR, unit.dest), dir)) {
        if (!existsSync(sourcePathOf(unit, rel))) extra.push({ unit, rel });
      }
    }
  }
  return extra;
}

function copyAll(drift) {
  for (const { unit, rel, content } of drift) {
    const dest = destPathOf(unit, rel);
    mkdirSync(dirname(dest), { recursive: true });
    // Unlink first: a hard link would otherwise let the copy rewrite the source.
    rmSync(dest, { force: true });
    if (content !== undefined) writeFileSync(dest, content);
    else copyFileSync(sourcePathOf(unit, rel), dest);
  }
}

function problemsFor(base, entries) {
  return entries
    .map(({ file, needle, min, max = Number.POSITIVE_INFINITY }) => {
      const target = join(base, file);
      const hits = existsSync(target) ? readFileSync(target, "utf8").split(needle).length - 1 : 0;
      if (hits >= min && hits <= max) return null;
      const wanted = max === Number.POSITIVE_INFINITY ? `at least ${min}` : `${min}-${max}`;
      return `${file} carries "${needle}" ${hits} time(s); needs ${wanted}`;
    })
    .filter(Boolean);
}

/** The publish path must be a real directory outside this repository. */
function publishProblems({ allowMissing }) {
  let stats;
  try {
    stats = lstatSync(PUBLISH_DIR);
  } catch {
    return allowMissing ? [] : [`no publish directory at ${PUBLISH_DIR}`];
  }
  if (stats.isSymbolicLink()) return [`${PUBLISH_DIR} is a symlink; publish to a real directory`];
  if (!stats.isDirectory()) return [`${PUBLISH_DIR} is not a directory`];
  return nestingProblems(realpathSync(PUBLISH_DIR));
}

/** Refuse a publish path equal to, inside, or above this repository. */
function nestingProblems(real) {
  const rootReal = realpathSync(ROOT);
  const within = (child, parent) => child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
  if (real === rootReal) return ["the publish directory resolves to this repository"];
  if (within(real, rootReal)) return ["the publish directory is inside this repository"];
  if (within(rootReal, real)) return ["this repository is inside the publish directory"];
  return [];
}

/** Nesting check for a publish path that does not exist yet, before anything is created. */
function prospectiveProblems() {
  let existing = PUBLISH_DIR;
  const tail = [];
  while (!existsSync(existing)) {
    tail.unshift(path.basename(existing));
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  return nestingProblems(join(realpathSync(existing), ...tail));
}

/** The publish directory must carry its relative package-name links. */
function publishLinkProblems() {
  const problems = [];
  for (const { path: rel, target } of LINKS) {
    const linkAt = join(PUBLISH_DIR, rel);
    let current;
    try {
      current = lstatSync(linkAt);
    } catch {
      problems.push(`missing link ${rel} -> ${target}`);
      continue;
    }
    if (!current.isSymbolicLink() || readlinkSync(linkAt) !== target) {
      problems.push(`link ${rel} must be a symlink to ${target}`);
    }
  }
  return problems;
}

/** The install path must be a symlink at the publish directory. */
function linkProblems() {
  let stats;
  try {
    stats = lstatSync(LINK_PATH);
  } catch {
    return [`no install at ${LINK_PATH}`];
  }
  if (!stats.isSymbolicLink()) {
    return [`${LINK_PATH} is a real directory; move it aside first (host-owned install)`];
  }
  let real;
  try {
    real = realpathSync(LINK_PATH);
  } catch {
    return [`${LINK_PATH} is a dangling symlink`];
  }
  const wanted = realpathSync(PUBLISH_DIR);
  return real === wanted ? [] : [`${LINK_PATH} points to ${real}, not ${wanted}`];
}

function ensureLinks() {
  for (const { path: rel, target } of LINKS) {
    const linkAt = join(PUBLISH_DIR, rel);
    mkdirSync(dirname(linkAt), { recursive: true });
    try {
      const current = lstatSync(linkAt);
      if (current.isSymbolicLink()) unlinkSync(linkAt);
      else if (current.isDirectory()) {
        throw new Error(`${linkAt} is a real directory; remove it before publishing`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    symlinkSync(target, linkAt, "dir");
  }
}

/** Refuse before any write when the install path holds a real directory. */
function installPreflight() {
  let stats;
  try {
    stats = lstatSync(LINK_PATH);
  } catch {
    return;
  }
  if (!stats.isSymbolicLink()) {
    throw new Error(`${LINK_PATH} is a real directory; move it aside first, then rerun`);
  }
}

function linkPublishDir() {
  const parent = dirname(LINK_PATH);
  mkdirSync(parent, { recursive: true });
  installPreflight();
  rmSync(LINK_PATH, { force: true });
  symlinkSync(PUBLISH_DIR, LINK_PATH, "dir");
  console.log(`linked ${LINK_PATH} -> ${PUBLISH_DIR}`);
}

// ---- run ------------------------------------------------------------------

console.log("sync-dev: FOR DEV ONLY — publishes to the sync drive");
console.log(`  source   ${ROOT}`);
console.log(`  publish  ${PUBLISH_DIR}`);
console.log(`  install  ${noLink ? "(skipped: --no-link)" : LINK_PATH}`);

const publishMissing = !existsSync(PUBLISH_DIR);

if (checkOnly) {
  if (publishMissing) {
    console.log(`publish directory missing: ${PUBLISH_DIR}`);
    process.exit(1);
  }
  const problems = [
    ...publishProblems({ allowMissing: false }),
    ...publishLinkProblems(),
    ...(noLink ? [] : linkProblems()),
    ...problemsFor(PUBLISH_DIR, FINGERPRINTS),
    ...problemsFor(ROOT, TREE_FINGERPRINTS),
  ];
  const drift = collectDrift();
  const extra = extraUnder();
  for (const { unit, rel } of drift) console.log(`  drift  ${join(unit.dest, rel)}`);
  for (const { unit, rel } of extra) console.log(`  extra  ${join(unit.dest, rel)}`);
  for (const line of problems) console.log(`  stale  ${line}`);
  const clean = drift.length === 0 && extra.length === 0 && problems.length === 0;
  console.log(clean ? "in sync; fingerprints ok" : "drift detected");
  process.exit(clean ? 0 : 1);
}

// Refusals come before any write.
if (!publishMissing) {
  for (const line of publishProblems({ allowMissing: false })) {
    console.error(`sync-dev: ${line}`);
    process.exit(1);
  }
}
if (!noLink) {
  try {
    installPreflight();
  } catch (error) {
    console.error(`sync-dev: ${error.message}`);
    process.exit(1);
  }
}

let drift;
try {
  drift = collectDrift();
} catch (error) {
  console.error(`sync-dev: ${error.message}`);
  process.exit(1);
}

if (publishMissing) {
  for (const line of prospectiveProblems()) {
    console.error(`sync-dev: ${line}`);
    process.exit(1);
  }
  mkdirSync(PUBLISH_DIR, { recursive: true });
  console.log(`created publish directory: ${PUBLISH_DIR}`);
}

const extra = extraUnder();
for (const { unit, rel } of drift) console.log(`  drift  ${join(unit.dest, rel)}`);
for (const { unit, rel } of extra) console.log(`  extra  ${join(unit.dest, rel)}`);

for (const { unit, rel } of extra) rmSync(destPathOf(unit, rel), { force: true });
if (extra.length > 0) console.log(`pruned ${extra.length} file(s)`);

copyAll(drift);
if (drift.length > 0) console.log(`copied ${drift.length} file(s)`);
else console.log("already in sync: 0 file(s) copied");

ensureLinks();
if (!noLink) linkPublishDir();

const remaining = collectDrift();
if (remaining.length > 0) {
  console.error(`sync-dev: ${remaining.length} file(s) still differ after copy`);
  for (const { unit, rel } of remaining) console.error(`  diff  ${join(unit.dest, rel)}`);
  process.exit(1);
}

const problems = [...problemsFor(PUBLISH_DIR, FINGERPRINTS), ...problemsFor(ROOT, TREE_FINGERPRINTS)];
if (problems.length > 0) {
  console.error("sync-dev: published build is missing current code");
  for (const line of problems) console.error(`  stale  ${line}`);
  process.exit(1);
}

console.log("fingerprints ok");
console.log("restart the session before relying on this build.");
