import { existsSync, readdirSync, readFileSync, realpathSync, type Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type SourceViolationKind = "relative-escape" | "boundary-disable";

export interface SourceViolation {
  /** Posix path relative to the repo root. */
  readonly file: string;
  /** 1-based line number. */
  readonly line: number;
  readonly kind: SourceViolationKind;
  readonly message: string;
}

/** Rules that guard package boundaries; they must never be disabled inline (AGENTS.md section 2). */
const BOUNDARY_RULES: readonly string[] = [
  "no-restricted-imports",
  "no-restricted-globals",
  "import/no-cycle",
];

const SKIPPED_DIRS = new Set(["node_modules", "dist", "coverage"]);
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * Matches string literals (consumed, so their contents are never mistaken for comments) and
 * comments. Only matches starting with `/` are comments.
 */
const STRING_OR_COMMENT =
  /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

/** Static, re-export, side-effect and dynamic import specifiers. Group 1 is the quote, group 2 the specifier. */
const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*(['"])([^'"\n]+)\1/g,
  /\b(?:import|require)\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g,
];

const DISABLE_DIRECTIVE = /(?:oxlint|eslint)-disable(?:-next-line|-line)?(?![\w-])/;

/** Directory entries sorted by name, so the output order is stable across platforms. */
function readSortedEntries(dir: string): Dirent[] {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function listSourceFiles(rootDir: string): { abs: string; pkgAbs: string }[] {
  const packagesDir = join(rootDir, "packages");
  const out: { abs: string; pkgAbs: string }[] = [];
  if (!existsSync(packagesDir)) return out;

  const walk = (dir: string, pkgAbs: string): void => {
    if (!existsSync(dir)) return;

    for (const entry of readSortedEntries(dir)) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, pkgAbs);
      else if (entry.isFile() && SOURCE_FILE.test(entry.name)) out.push({ abs, pkgAbs });
    }
  };

  for (const pkg of readSortedEntries(packagesDir)) {
    if (!pkg.isDirectory()) continue;
    const pkgAbs = join(packagesDir, pkg.name);
    walk(pkgAbs, pkgAbs);
  }
  return out;
}

/** Returns the source with every comment replaced by spaces (newlines kept), plus the comments. */
function splitComments(text: string): {
  code: string;
  comments: { start: number; text: string }[];
} {
  const comments: { start: number; text: string }[] = [];
  const chars = text.split("");
  for (const m of text.matchAll(STRING_OR_COMMENT)) {
    if (!m[0].startsWith("/")) continue;
    const start = m.index;
    comments.push({ start, text: m[0] });
    for (let i = start; i < start + m[0].length; i++) {
      if (chars[i] !== "\n") chars[i] = " ";
    }
  }
  return { code: chars.join(""), comments };
}

const lineAt = (text: string, index: number): number => {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
};

// Resolve the nearest existing ancestor too: emitted .js targets may not exist yet.
function resolveRealPath(target: string): string {
  if (existsSync(target)) return realpathSync(target);

  const parent = dirname(target);
  if (parent === target) return target;

  return join(resolveRealPath(parent), relative(parent, target));
}

function isEscape(pkgAbs: string, target: string): boolean {
  const rel = relative(resolveRealPath(pkgAbs), resolveRealPath(target));
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function ruleMatches(token: string, rule: string): boolean {
  return token === rule || token.endsWith(`/${rule}`);
}

function checkDisableComment(commentText: string): { rule?: string; bare: boolean } | undefined {
  const m = DISABLE_DIRECTIVE.exec(commentText);
  if (!m) return undefined;
  const rest =
    commentText
      .slice(m.index + m[0].length)
      .replace(/\*\/\s*$/, "")
      .split("--")[0] ?? "";
  const tokens = rest.split(/[\s,]+/).filter((t) => t !== "");
  if (tokens.length === 0) return { bare: true };
  for (const token of tokens) {
    const rule = BOUNDARY_RULES.find((r) => ruleMatches(token, r));
    if (rule) return { rule, bare: false };
  }
  return undefined;
}

/**
 * Scans package source files outside dist, node_modules and coverage for boundary escapes:
 * - relative imports that resolve outside their own package (`relative-escape`);
 * - inline disables of boundary rules, or bare disables that silence every rule (`boundary-disable`).
 */
export function scanSources(rootDir: string): SourceViolation[] {
  const violations: SourceViolation[] = [];

  for (const { abs, pkgAbs } of listSourceFiles(rootDir)) {
    const source: ScannedFile = {
      rootDir,
      abs,
      pkgAbs,
      file: toPosix(relative(rootDir, abs)),
      text: readFileSync(abs, "utf8"),
    };
    const { code, comments } = splitComments(source.text);

    violations.push(...findRelativeEscapes(source, code));
    violations.push(...findBoundaryDisables(source, comments));
  }

  return violations;
}

interface ScannedFile {
  readonly rootDir: string;
  readonly abs: string;
  readonly pkgAbs: string;
  /** Posix path relative to the repo root. */
  readonly file: string;
  readonly text: string;
}

/** Relative import specifiers in `code` (comments blanked) that resolve outside the package. */
function findRelativeEscapes(source: ScannedFile, code: string): SourceViolation[] {
  const violations: SourceViolation[] = [];

  // A specifier may match more than one pattern; report it once, keyed by its position.
  const seen = new Set<number>();
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const m of code.matchAll(pattern)) {
      const spec = m[2];
      const quote = m[1];
      if (spec === undefined || quote === undefined || !spec.startsWith(".")) continue;

      const specIndex = (m.index ?? 0) + m[0].indexOf(quote + spec + quote);
      if (seen.has(specIndex)) continue;
      seen.add(specIndex);

      const target = resolve(dirname(source.abs), spec);
      const throughNodeModules = spec.split("/").includes("node_modules");
      if (!throughNodeModules && !isEscape(source.pkgAbs, target)) continue;

      violations.push({
        file: source.file,
        line: lineAt(source.text, specIndex),
        kind: "relative-escape",
        message: `relative import "${spec}" escapes its package (resolves to ${toPosix(relative(source.rootDir, target))}); import through the package's public exports instead`,
      });
    }
  }

  return violations;
}

/** Inline disables of a boundary rule, or bare disables that silence every rule. */
function findBoundaryDisables(
  source: ScannedFile,
  comments: readonly { start: number; text: string }[],
): SourceViolation[] {
  const violations: SourceViolation[] = [];

  for (const comment of comments) {
    const found = checkDisableComment(comment.text);
    if (!found) continue;

    violations.push({
      file: source.file,
      line: lineAt(source.text, comment.start),
      kind: "boundary-disable",
      message: found.bare
        ? "bare oxlint/eslint disable with no rule list silences boundary rules too; name the rules explicitly"
        : `disabling boundary rule "${found.rule}" is not allowed; fix the import instead`,
    });
  }

  return violations;
}
