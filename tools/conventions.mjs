// Enforces docs/conventions.md §1: library code throws or rejects with its typed error, never a
// bare `Error`, `TypeError` or `RangeError`. Files ending in `.internal-assert.ts` hold invariant assertions
// and are exempt.
//
// Existing violations are recorded per file in tools/conventions-baseline.json. The check fails
// when a file gains a violation or a new file has one, and when the baseline is higher than the
// code, so that each fix lowers the baseline in the same change. `--update` rewrites the
// baseline but refuses to raise any count. Private packages (test harnesses) are not library
// code and are not scanned.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findFiles, readJson } from "./workspace.mjs";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const baselinePath = join(rootDir, "tools/conventions-baseline.json");
// Any constructed `Error`, `TypeError` or `RangeError`, thrown, rejected or returned, and the
// `new`-less `Error(...)` call in throw or reject position. `new FooError(` does not match.
const BANNED = /\bnew (?:Type|Range)?Error\(|(?:\bthrow\s+|\breject\(\s*)(?:Type|Range)?Error\(/g;

function toPosix(path) {
  return path.split(sep).join("/");
}

function isLibrarySource(name, path) {
  if (!/\.tsx?$/.test(name) || name.endsWith(".d.ts")) return false;
  if (name.endsWith(".internal-assert.ts")) return false;
  if (/\.(test|spec)\.tsx?$/.test(name)) return false;
  return !toPosix(path).includes("/__tests__/");
}

function isPublished(packageDir) {
  const manifestPath = join(packageDir, "package.json");
  return existsSync(manifestPath) && readJson(manifestPath).private !== true;
}

/** `src` of the published packages at `libraries/<lib>` and `libraries/<lib>/packages/<pkg>`. */
function sourceDirectories() {
  const librariesDir = join(rootDir, "libraries");
  const packageDirs = [];
  for (const library of readdirSync(librariesDir)) {
    packageDirs.push(join(librariesDir, library));
    const packagesDir = join(librariesDir, library, "packages");
    if (!existsSync(packagesDir)) continue;
    for (const pkg of readdirSync(packagesDir)) packageDirs.push(join(packagesDir, pkg));
  }
  return packageDirs
    .filter((dir) => isPublished(dir) && existsSync(join(dir, "src")))
    .map((dir) => join(dir, "src"));
}

function countViolations() {
  const counts = {};
  for (const dir of sourceDirectories()) {
    for (const path of findFiles(dir, isLibrarySource)) {
      const count = readFileSync(path, "utf8").match(BANNED)?.length ?? 0;
      if (count > 0) counts[toPosix(relative(rootDir, path))] = count;
    }
  }
  return counts;
}

const actual = countViolations();
const baseline = existsSync(baselinePath) ? readJson(baselinePath) : {};
const raised = [];
const lowered = [];
for (const file of new Set([...Object.keys(actual), ...Object.keys(baseline)])) {
  const now = actual[file] ?? 0;
  const allowed = baseline[file] ?? 0;
  if (now > allowed) raised.push(`${file}: ${now} (baseline ${allowed})`);
  else if (now < allowed) lowered.push(`${file}: ${now} (baseline ${allowed})`);
}

if (process.argv.includes("--update")) {
  // A missing baseline is being created, so there is nothing to raise.
  if (existsSync(baselinePath) && raised.length > 0) {
    for (const entry of raised) console.error(`conventions: refusing to raise ${entry}`);
    process.exit(1);
  }
  const sorted = Object.fromEntries(Object.entries(actual).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`conventions: baseline written (${Object.keys(sorted).length} files)`);
  process.exit(0);
}

for (const entry of raised) {
  console.error(
    `conventions: ${entry}. Throw the library's typed error instead of Error/TypeError/RangeError (docs/conventions.md §1).`,
  );
}
for (const entry of lowered) {
  console.error(
    `conventions: ${entry}. Fewer violations than recorded: run \`node tools/conventions.mjs --update\` to lower the baseline.`,
  );
}
if (raised.length > 0 || lowered.length > 0) process.exit(1);

const total = Object.values(actual).reduce((sum, count) => sum + count, 0);
console.log(
  `conventions: ${total} baseline violations in ${Object.keys(actual).length} files, none new`,
);
