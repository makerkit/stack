import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  PUBLISHED_PACKAGE_DIRS,
  isChangesetFile,
  requiresChangeset,
} from "./requires-changeset.ts";

const DEFAULT_BASE = "origin/main";

function parseBase(argv: readonly string[]): string {
  let base = DEFAULT_BASE;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--base requires a git ref");
      }
      base = value;
      i++;
    } else if (arg?.startsWith("--base=")) {
      base = arg.slice("--base=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (base.length === 0) {
    throw new Error("--base requires a non-empty git ref");
  }
  return base;
}

function git(args: readonly string[]): string[] {
  const out = execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return out.split("\n").filter((line) => line.length > 0);
}

function refExists(ref: string): boolean {
  try {
    git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Files changed on this branch: committed since `base`, uncommitted and untracked. A changeset
 * must be added since `base` or in the working tree; editing an existing one does not count.
 * Changeset paths that no longer exist are dropped.
 */
function changedFiles(base: string): string[] {
  const repoRoot = git(["rev-parse", "--show-toplevel"])[0] ?? process.cwd();
  const committed = git(["diff", "--name-only", `${base}...HEAD`]);
  const uncommitted = git(["diff", "--name-only", "HEAD"]);
  const untracked = git(["ls-files", "--others", "--exclude-standard"]);
  const addedCommitted = git(["diff", "--diff-filter=A", "--name-only", `${base}...HEAD`]);
  const addedUncommitted = git(["diff", "--diff-filter=A", "--name-only", "HEAD"]);
  const added = new Set([...addedCommitted, ...addedUncommitted, ...untracked]);
  const changed = [...new Set([...committed, ...uncommitted, ...untracked])];

  return changed.filter((file) => {
    if (!isChangesetFile(file)) return true;

    return added.has(file) && existsSync(join(repoRoot, file));
  });
}

function printMissingChangeset(packages: readonly string[]): void {
  const lines = packages.map((name) => {
    const dir = PUBLISHED_PACKAGE_DIRS.find((entry) => entry.name === name)?.dir ?? "";
    return `  - ${name} (libraries/booking/${dir})`;
  });

  console.error(
    [
      "check-changeset: published packages changed but no new changeset was added:",
      ...lines,
      "",
      "Add one with `node_modules/.bin/changeset` (or `node_modules/.bin/changeset --empty`",
      "for internal-only changes) and commit the new .changeset/*.md file.",
    ].join("\n"),
  );
}

function main(argv: readonly string[]): number {
  let base: string;
  try {
    base = parseBase(argv);
  } catch (error) {
    console.error(`check-changeset: ${(error as Error).message}`);
    console.error("usage: check-changeset [--base <ref>]   (default: origin/main)");
    return 2;
  }

  if (!refExists(base)) {
    console.error(
      `check-changeset: base ref "${base}" does not exist in this repository.\n` +
        "Fetch it (e.g. `git fetch origin main`) or pass another ref with --base <ref>.",
    );
    return 1;
  }

  const bookingDir = "libraries/booking/";
  const files = changedFiles(base).flatMap((file) => {
    if (file.startsWith(`${bookingDir}packages/`)) return [file.slice(bookingDir.length)];
    return isChangesetFile(file) ? [file] : [];
  });
  const result = requiresChangeset(files);
  if (result.ok) {
    if (result.packages.length === 0) {
      console.log("check-changeset: ok (no published package changed)");
    } else {
      console.log(`check-changeset: ok (changeset present for: ${result.packages.join(", ")})`);
    }
    return 0;
  }

  printMissingChangeset(result.packages);
  return 1;
}

process.exitCode = main(process.argv.slice(2));
