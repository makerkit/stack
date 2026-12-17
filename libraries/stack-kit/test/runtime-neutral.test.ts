import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";

// The root entry and ./sql must run on Workers and in browsers: no runtime dependencies and
// no Node-only APIs. Driver subpaths and ./testing may import their driver.
const src = join(import.meta.dirname, "../src");
const portable = [
  ...readdirSync(src)
    .filter((file) => file.endsWith(".ts") && file !== "testing.ts")
    .map((file) => join(src, file)),
  ...[
    "index",
    "executor",
    "template",
    "schema-name",
    "isolation",
    "migrations",
    "invalid-input",
  ].map((name) => join(src, "sql", `${name}.ts`)),
];

describe("portable entry points", () => {
  test.each(portable.map((path) => [path.slice(src.length + 1), path]))(
    "%s imports only relative modules and no Node globals",
    (_name, path) => {
      const source = readFileSync(path, "utf8");
      const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]);
      for (const specifier of specifiers) expect(specifier).toMatch(/^\.\.?\//);
      expect(source).not.toMatch(/\b(?:Buffer|process)\.|\brequire\(|\bimport\(/);
    },
  );

  test("the manifest declares no runtime dependencies", () => {
    const manifest = JSON.parse(readFileSync(join(src, "../package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(manifest.dependencies).toBeUndefined();
    expect(Object.keys(manifest.peerDependenciesMeta as object).sort()).toEqual(
      Object.keys(manifest.peerDependencies as object).sort(),
    );
  });
});
