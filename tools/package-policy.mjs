// Checks every published manifest under libraries/ against the package rules in
// docs/conventions.md §10. Run from the repository root: `node tools/package-policy.mjs`.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findPublishedManifests, readJson } from "./workspace.mjs";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const REPOSITORY_URL = "git+https://github.com/makerkit/stack.git";
const HOMEPAGE_BASE = "https://github.com/makerkit/stack/tree/main/";

// Booking has no workspace manifest; the root `api-report` command runs its reporter directly.
const ROOT_API_REPORTERS = { "libraries/booking": "libraries/booking/tools/api-report/src/cli.ts" };

const rootManifest = readJson(join(rootDir, "package.json"));
const libraryChecks = readFileSync(join(rootDir, "tools/library-checks.mjs"), "utf8");

function toPosix(path) {
  return path.split(sep).join("/");
}

/** The libraries/<name> directory that owns a package directory. */
function libraryRoot(packageDir) {
  return packageDir.split("/").slice(0, 2).join("/");
}

function hasApiReportScript(manifest) {
  return typeof manifest.scripts?.["api-report"] === "string";
}

function apiReportOwner(packageDir, manifest) {
  if (hasApiReportScript(manifest)) return packageDir;
  const library = libraryRoot(packageDir);
  const libraryManifestPath = join(rootDir, library, "package.json");
  if (existsSync(libraryManifestPath) && hasApiReportScript(readJson(libraryManifestPath))) {
    return `${library}/package.json`;
  }
  const reporter = ROOT_API_REPORTERS[library];
  if (reporter && libraryChecks.includes(reporter)) return reporter;
  return undefined;
}

/** Every key under `exports`, conditions nested at any depth, with its path for messages. */
function exportKeys(value, prefix = "exports") {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const path = `${prefix}[${JSON.stringify(key)}]`;
    return [{ key, path }, ...exportKeys(child, path)];
  });
}

function checkManifest(packageDir, manifest) {
  const problems = [];
  const absoluteDir = join(rootDir, packageDir);

  if (manifest.license !== "MIT") problems.push("Expected the MIT license");

  for (const entry of manifest.files ?? []) {
    // dist is a build output; a clean checkout has none, and the pack checks cover it.
    if (entry === "dist" || entry.startsWith("dist/")) continue;
    if (!existsSync(join(absoluteDir, entry)))
      problems.push(`files entry "${entry}" does not exist`);
  }

  if (manifest.engines?.node !== rootManifest.engines.node) {
    problems.push(`engines.node must equal the root value "${rootManifest.engines.node}"`);
  }

  if (
    manifest.publishConfig?.registry !== "https://registry.npmjs.org/" ||
    manifest.publishConfig.access !== "public"
  ) {
    problems.push("Stack libraries must target public npm");
  }
  const repository = manifest.repository;
  if (
    repository?.type !== "git" ||
    repository.url !== REPOSITORY_URL ||
    repository.directory !== packageDir
  ) {
    problems.push(
      `repository must be { type: "git", url: "${REPOSITORY_URL}", directory: "${packageDir}" }`,
    );
  }
  const homepage = `${HOMEPAGE_BASE}${packageDir}#readme`;
  if (manifest.homepage !== homepage) problems.push(`homepage must be "${homepage}"`);

  if (manifest.exports?.["./package.json"] !== "./package.json") {
    problems.push(`exports must map "./package.json" to "./package.json"`);
  }
  // The packages are ESM-only. attw's esm-only profile skips the CommonJS resolutions, so it
  // would not notice a `require` condition, even one that points at an `.mjs` file.
  for (const { key, path } of exportKeys(manifest.exports)) {
    if (key === "require" || key === "module") {
      problems.push(
        `exports must not use the "${key}" condition (${path}); the package is ESM-only`,
      );
    }
  }
  for (const group of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, range] of Object.entries(manifest[group] ?? {})) {
      if (name.startsWith("@makerkit/") && range !== "workspace:^") {
        problems.push(`${group}.${name} must use workspace:^ for compatible Stack updates`);
      }
    }
  }
  if (manifest.sideEffects !== false) problems.push("sideEffects must be false");
  if (manifest.type !== "module") problems.push(`type must be "module"`);

  if (!apiReportOwner(packageDir, manifest)) {
    problems.push(
      "no api-report script on the package or its library workspace manifest (docs/conventions.md §10)",
    );
  }
  return problems;
}

const changesets = readJson(join(rootDir, ".changeset/config.json"));
const families = new Map([
  ["libraries/booking", []],
  ["libraries/forms", []],
]);
let failures = 0;
let checked = 0;
for (const manifestPath of findPublishedManifests(join(rootDir, "libraries"))) {
  const manifest = readJson(manifestPath);
  checked++;
  const packageDir = toPosix(relative(rootDir, dirname(manifestPath)));
  families.get(libraryRoot(packageDir))?.push(manifest);
  for (const problem of checkManifest(packageDir, manifest)) {
    console.error(`package-policy: ${manifest.name} (${packageDir}): ${problem}`);
    failures++;
  }
}

if (
  changesets.fixed.length !== families.size ||
  changesets.linked.length ||
  changesets.access !== "public"
) {
  throw new Error("Only Booking and Forms should have fixed release groups");
}
for (const [library, members] of families) {
  const names = new Set(members.map(({ name }) => name));
  const group = changesets.fixed.find((group) => group.some((name) => names.has(name)));
  if (
    !group ||
    group.length !== names.size ||
    !group.every((name) => names.has(name)) ||
    new Set(group).size !== group.length
  ) {
    throw new Error(`The fixed group for ${library} must contain exactly its public packages`);
  }
  if (new Set(members.map(({ version }) => version)).size !== 1) {
    throw new Error(`All packages in ${library} must have the same version`);
  }
}
if (failures > 0) {
  console.error(`package-policy: ${failures} problem(s) in published manifests`);
  process.exit(1);
}
console.log(`package-policy: ${checked} published manifests pass`);
