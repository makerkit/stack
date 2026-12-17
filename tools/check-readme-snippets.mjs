// Typechecks the TypeScript snippets in every libraries/**/README.md, and in every Markdown page
// under a libraries/**/docs/recipes/ directory, against the built workspace packages, with the
// repository's strict compiler options (docs/conventions.md §10).
//
// - Each ```ts or ```typescript block is its own module.
// - `<!-- snippet:skip -->` on the line before a block skips it. Use it only for blocks that are
//   not TypeScript programs. `<!-- snippet:skip <reason> -->` records why.
// - `<!-- snippet:preamble -->` marks a block that is prepended to every later block in the same
//   README. Use it for `declare const` stand-ins for host code, not for fake implementations.
//   A checked block's body runs in its own scope, so it may redefine a name a preamble declares.
// - `<!-- snippet:reset -->` drops the preambles collected so far, for a section that starts a new
//   program. It may be combined with `preamble` on consecutive lines.
// - `<!-- snippet:types @cloudflare/workers-types -->` anywhere in a README replaces the ambient
//   `node` types for all of its blocks, for code that runs on another platform.
// - `<!-- snippet:lib dom -->` anywhere in a README adds that `lib` to all of its blocks, for
//   browser code.
// - `<!-- snippet:tested-by path/to/test.ts -->` hands a README whose examples a package test
//   already compiles and runs over to that test. The path is relative to the README and must exist.
//   The test, or a module it imports by a relative path (directly or through other such modules),
//   must hold the README's path relative to that file as a whole string literal (as `new URL(...)`
//   or `readFileSync` would). Comments, including commented-out imports, do not count: a test
//   that never reads the README does not exempt it, and its blocks are compiled here as usual.
//
// Run `pnpm build` first: snippets resolve packages through their built declarations. That is why
// this runs as `pnpm check:snippets` (in `pnpm ready` and CI, after the build) rather than in the
// pre-commit `pnpm check`.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { findFiles, findManifests, readJson } from "./workspace.mjs";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const workDir = join(rootDir, "node_modules/.cache/readme-snippets");
const MARKER = /^<!-- snippet:(?:(skip)(?: [^>]+)?|(preamble|reset)) -->$/;
const TYPES = /^<!-- snippet:types (\S+) -->$/m;
const LIB = /^<!-- snippet:lib (\S+) -->$/m;
const TESTED_BY = /^<!-- snippet:tested-by (\S+) -->$/m;
const OPEN_FENCE = /^(\s*)```(?:ts|typescript)\s*$/;
const CLOSE_FENCE = /^\s*```\s*$/;
const ANY_FENCE = /^\s*```/;

// Mirrors tsconfig.base.json; the snippets are checked as a consumer would compile them.
const compilerOptions = {
  strict: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  verbatimModuleSyntax: true,
  isolatedModules: true,
  module: "nodenext",
  moduleResolution: "nodenext",
  target: "es2023",
  lib: ["es2023"],
  skipLibCheck: true,
  noEmit: true,
};

function toPosix(path) {
  return path.split(sep).join("/");
}

/** The snippet markers on the consecutive non-blank lines just before `index`. */
function markersBefore(lines, index) {
  const markers = new Set();
  for (let i = index - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (line === "") continue;
    const marker = MARKER.exec(line);
    if (!marker) break;
    markers.add(marker[1] ?? marker[2]);
  }
  return markers;
}

/** Fenced TypeScript blocks with their 1-based README line of the first code line. */
function extractBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN_FENCE.exec(lines[i] ?? "");
    if (!open) {
      // Skip over other fenced blocks so their contents are never read as markdown.
      if (ANY_FENCE.test(lines[i] ?? "")) {
        i++;
        while (i < lines.length && !CLOSE_FENCE.test(lines[i] ?? "")) i++;
      }
      continue;
    }
    const indent = open[1]?.length ?? 0;
    const markers = markersBefore(lines, i);
    const code = [];
    const firstLine = i + 2;
    i++;
    while (i < lines.length && !CLOSE_FENCE.test(lines[i] ?? "")) {
      code.push((lines[i] ?? "").slice(indent));
      i++;
    }
    let kind = "check";
    if (markers.has("skip")) kind = "skip";
    else if (markers.has("preamble")) kind = "preamble";
    blocks.push({ kind, reset: markers.has("reset"), code: code.join("\n"), firstLine });
  }
  return blocks;
}

function linkOnce(target, name, nodeModules) {
  const path = join(nodeModules, name);
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, "dir");
}

function linkDependencies(fromNodeModules, nodeModules) {
  if (!existsSync(fromNodeModules)) return;
  for (const entry of readdirSync(fromNodeModules)) {
    if (entry.startsWith(".")) continue;
    const path = join(fromNodeModules, entry);
    if (entry.startsWith("@")) {
      for (const scoped of readdirSync(path))
        linkOnce(join(path, scoped), `${entry}/${scoped}`, nodeModules);
    } else {
      linkOnce(path, entry, nodeModules);
    }
  }
}

/**
 * One node_modules for every snippet: each workspace package by name, then the dependencies the
 * root and the packages already installed. pnpm keeps dependencies per package, so a README can
 * import any package its library uses.
 */
function prepareNodeModules(manifests) {
  const nodeModules = join(workDir, "node_modules");
  for (const { manifest, dir } of manifests) linkOnce(dir, manifest.name, nodeModules);
  linkDependencies(join(rootDir, "node_modules"), nodeModules);
  for (const { dir } of manifests) linkDependencies(join(dir, "node_modules"), nodeModules);
}

function assertBuilt(manifests) {
  const missing = manifests
    .filter(({ manifest, dir }) => manifest.private !== true && !existsSync(join(dir, "dist")))
    .map(({ manifest }) => manifest.name);
  if (missing.length > 0) {
    console.error(
      `readme-snippets: missing builds for ${missing.join(", ")}. Run pnpm build first.`,
    );
    process.exit(1);
  }
}

/**
 * Each README block reads as a standalone example, so it may repeat an import line that a
 * preamble already has. Blank out the repeats (keeping line numbers) to avoid duplicate bindings.
 */
function withoutRepeatedImports(segments) {
  const seen = new Set();
  return segments.map((segment) => {
    const lines = segment.code.split("\n").map((line) => {
      if (!/^import\s.*;\s*$/.test(line)) return line;
      const normalized = line.replace(/\s+/g, " ").trim();
      if (seen.has(normalized)) return "";
      seen.add(normalized);
      return line;
    });
    return { ...segment, code: lines.join("\n") };
  });
}

/**
 * Wraps the block's statements in braces after its imports, so its declarations shadow the
 * preamble's instead of colliding with them. Blocks that export, or import after other code, are
 * left as they are. Line numbers are preserved; the closing brace is one extra line.
 */
function scoped(block) {
  const lines = block.code.split("\n");
  let body = 0;
  let inImport = false;
  for (const [index, line] of lines.entries()) {
    if (inImport || /^import\s/.test(line)) {
      inImport = !/;\s*$/.test(line);
      body = index + 1;
    } else if (line.trim() !== "") break;
  }
  const rest = lines.slice(body);
  if (rest.some((line) => /^(import|export)\s/.test(line))) return block;
  if (rest.every((line) => line.trim() === "")) return block;
  const statements = lines.map((line, index) => (index === body ? `{ ${line}` : line));
  return { ...block, code: `${statements.join("\n")}\n}` };
}

function slug(readme) {
  // Recipe pages share a directory, so their file name keeps their snippets apart.
  const source = isReadme(readme) ? dirname(readme) : readme.replace(/\.md$/, "");
  return toPosix(relative(rootDir, source)).replaceAll("/", "__");
}

/**
 * The module specifiers and string literal values of a TypeScript or JavaScript module, read
 * from its syntax tree, so text in comments or inside other strings never counts.
 * `@babel/parser` is used because TypeScript 7 has no JavaScript parser API.
 */
function scanModule(path) {
  const plugins = /\.[cm]?tsx?$/.test(path) ? ["typescript"] : [];
  if (path.endsWith("x")) plugins.push("jsx");
  const ast = parse(readFileSync(path, "utf8"), {
    sourceType: "module",
    plugins,
    createImportExpressions: true,
  });
  const specifiers = [];
  const strings = [];
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (typeof node !== "object" || node === null || typeof node.type !== "string") return;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration":
        if (node.source) specifiers.push(node.source.value);
        break;
      case "ImportExpression":
        if (node.source.type === "StringLiteral") specifiers.push(node.source.value);
        break;
      case "TSExternalModuleReference":
        specifiers.push(node.expression.value);
        break;
      case "StringLiteral":
        strings.push(node.value);
        break;
      case "TemplateLiteral":
        if (node.expressions.length === 0) strings.push(node.quasis[0]?.value.cooked ?? "");
        break;
    }
    for (const [key, child] of Object.entries(node)) {
      if (!["loc", "start", "end", "extra", "leadingComments", "trailingComments"].includes(key)) {
        visit(child);
      }
    }
  };
  visit(ast.program);
  return { specifiers, strings };
}

/** The test and every module it reaches through relative imports, such as a test helper. */
function testModules(testPath) {
  const seen = new Map();
  const pending = [testPath];
  while (pending.length > 0) {
    const path = pending.pop();
    if (seen.has(path) || !existsSync(path)) continue;
    const scanned = scanModule(path);
    seen.set(path, scanned);
    for (const specifier of scanned.specifiers) {
      if (/^\.\.?\//.test(specifier)) pending.push(resolve(dirname(path), specifier));
    }
  }
  return seen;
}

/**
 * Whether the test that `snippet:tested-by` names exists and refers to the README by its path
 * relative to the test, or a module the test imports does. Reports a missing test; a test that
 * does not read the README leaves the README's blocks to be compiled here.
 */
function readsReadme(readme, testedBy) {
  const readmePath = toPosix(relative(rootDir, readme));
  const testPath = resolve(dirname(readme), testedBy);
  if (!existsSync(testPath)) {
    errors.push(`${readmePath}: snippet:tested-by names a missing file, ${testedBy}`);
    return false;
  }
  // The README's path relative to a module must be a whole string literal there, as
  // `new URL("../README.md", import.meta.url)` has it; a comment or a longer path does not count.
  const reads = [...testModules(testPath)].some(([path, { strings }]) =>
    strings.includes(toPosix(relative(dirname(path), readme))),
  );
  if (!reads) {
    console.warn(
      `${readmePath}: neither ${testedBy} nor a module it imports refers to the README by its relative path; compiling the README's blocks.`,
    );
  }
  return reads;
}

function isReadme(path) {
  return path.endsWith(`${sep}README.md`);
}

function isRecipe(path) {
  return path.endsWith(".md") && path.includes(`${sep}docs${sep}recipes${sep}`);
}

const manifests = findManifests(join(rootDir, "libraries")).map((path) => ({
  manifest: readJson(path),
  dir: dirname(path),
}));
assertBuilt(manifests);

rmSync(workDir, { recursive: true, force: true });
mkdirSync(workDir, { recursive: true });
writeFileSync(join(workDir, "package.json"), JSON.stringify({ private: true, type: "module" }));
prepareNodeModules(manifests);

const readmes = findFiles(
  join(rootDir, "libraries"),
  (name, path) => name === "README.md" || isRecipe(path),
);
const sources = new Map();
const errors = [];
/** Generated files by their ambient `types` and `lib`; each group compiles as its own program. */
const programs = new Map();
const summary = [];
for (const readme of readmes) {
  const text = readFileSync(readme, "utf8");
  const blocks = extractBlocks(text);
  if (blocks.length === 0) continue;
  const testedBy = TESTED_BY.exec(text)?.[1];
  if (testedBy && readsReadme(readme, testedBy)) {
    const readmePath = toPosix(relative(rootDir, readme));
    summary.push({
      readmePath,
      checked: 0,
      skipped: 0,
      preambles: 0,
      testedBy,
      blocks: blocks.length,
    });
    continue;
  }
  const lib = LIB.exec(text)?.[1];
  const environment = JSON.stringify({
    types: [TYPES.exec(text)?.[1] ?? "node"],
    lib: lib ? [...compilerOptions.lib, lib] : compilerOptions.lib,
  });
  if (!programs.has(environment)) programs.set(environment, []);

  const readmePath = toPosix(relative(rootDir, readme));
  let preamble = [];
  let preambles = 0;
  let checked = 0;
  let skipped = 0;
  const emit = (segments) => {
    const last = segments.at(-1);
    const file = join(workDir, slug(readme), `snippet-${last.firstLine}.ts`);
    const deduplicated = withoutRepeatedImports(segments);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${deduplicated.map((segment) => segment.code).join("\n")}\nexport {};\n`);
    sources.set(resolve(file), { readmePath, segments: deduplicated });
    programs.get(environment).push(resolve(file));
  };
  for (const [index, block] of blocks.entries()) {
    if (block.reset) preamble = [];
    if (block.kind === "skip") {
      skipped++;
      continue;
    }
    if (block.kind === "preamble") {
      preambles++;
      preamble.push(block);
      // A preamble that no later block uses is still compiled, so it cannot rot unseen.
      const next = blocks.slice(index + 1).find((later) => later.kind !== "skip");
      if (!next || next.reset) emit(preamble);
      continue;
    }
    checked++;
    emit([...preamble, scoped(block)]);
  }
  summary.push({ readmePath, checked, skipped, preambles });
}

/** Maps a line of a generated snippet file back to its README line. */
function readmeLocation(file, line) {
  const source = sources.get(resolve(rootDir, file));
  if (!source) return `${file}:${line}`;
  let remaining = line;
  for (const segment of source.segments) {
    const length = segment.code.split("\n").length;
    if (remaining <= length) return `${source.readmePath}:${segment.firstLine + remaining - 1}`;
    remaining -= length;
  }
  return `${source.readmePath} (generated export)`;
}

const DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): (error TS\d+: .*)$/;
// Run the workspace compiler directly. Package manager warnings are not diagnostics.
const typescript = fileURLToPath(import.meta.resolve("typescript/package.json"));
const compiler = resolve(dirname(typescript), readJson(typescript).bin.tsc);
let failed = false;
for (const [index, [environment, files]] of [...programs.entries()].entries()) {
  const project = join(workDir, `tsconfig.${index}.json`);
  writeFileSync(
    project,
    JSON.stringify(
      { compilerOptions: { ...compilerOptions, ...JSON.parse(environment) }, files },
      null,
      2,
    ),
  );
  const tsc = spawnSync(process.execPath, [compiler, "--project", project, "--pretty", "false"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (tsc.error) throw tsc.error;
  if (tsc.status !== 0) failed = true;
  for (const line of `${tsc.stdout}${tsc.stderr}`.split("\n")) {
    const match = DIAGNOSTIC.exec(line);
    if (match) errors.push(`${readmeLocation(match[1], Number(match[2]))}: ${match[4]}`);
    else if (line.trim() !== "" && !line.startsWith(" ")) errors.push(line);
    else if (line.trim() !== "") errors[errors.length - 1] += `\n${line}`;
  }
}

for (const { readmePath, checked, skipped, preambles, testedBy, blocks } of summary) {
  if (testedBy) {
    console.log(`readme-snippets: ${readmePath}: ${blocks} tested by ${testedBy}`);
    continue;
  }
  const extra = preambles > 0 ? `, ${preambles} preamble` : "";
  console.log(`readme-snippets: ${readmePath}: ${checked} checked, ${skipped} skipped${extra}`);
}
const totalChecked = summary.reduce((sum, entry) => sum + entry.checked, 0);
const totalSkipped = summary.reduce((sum, entry) => sum + entry.skipped, 0);
const totalPreambles = summary.reduce((sum, entry) => sum + entry.preambles, 0);
const totalTested = summary.reduce((sum, entry) => sum + (entry.blocks ?? 0), 0);

if (failed || errors.length > 0) {
  for (const error of errors) console.error(error);
  console.error(`readme-snippets: ${errors.length} error(s) in ${totalChecked} checked snippets`);
  process.exit(1);
}
console.log(
  `readme-snippets: ${totalChecked} snippets and ${totalPreambles} preambles typecheck, ${totalTested} tested by package tests, ${totalSkipped} skipped`,
);
