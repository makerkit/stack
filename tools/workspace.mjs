// Filesystem helpers shared by the repository checks in tools/.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "coverage"]);

/** Paths of files under `dir` accepted by `matches`, skipping build output and dot directories. */
export function findFiles(dir, matches) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(path, matches));
    else if (entry.isFile() && matches(entry.name, path)) found.push(path);
  }
  return found.sort((a, b) => a.localeCompare(b));
}

/** Every package.json under `dir`. */
export function findManifests(dir) {
  return findFiles(dir, (name) => name === "package.json");
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Manifests under `dir` that npm would publish: every package.json not marked `private`. */
export function findPublishedManifests(dir) {
  return findManifests(dir).filter((path) => readJson(path).private !== true);
}
