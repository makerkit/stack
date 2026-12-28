import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { findPublishedManifests, readJson } from "./workspace.mjs";

// Node resolves self-references through exports, even in a checkout with no dist directory.
const all = process.argv.includes("--all");
const paths = all ? findPublishedManifests("libraries") : ["package.json"];
for (const path of paths) {
  const manifest = readJson(path);
  const require = createRequire(resolve(path));
  void test(manifest.name + " exposes TypeScript for every public entry", () => {
    assert.ok(manifest.scripts.typecheck);
    assert.ok(manifest.scripts["test:unit"]);
    const published = {};
    for (const [key, entry] of Object.entries(manifest.exports)) {
      if (key === "./package.json") {
        published[key] = entry;
        continue;
      }
      const specifier = manifest.name + key.slice(1);
      const { source, ...built } = entry;
      assert.equal(Object.keys(entry)[0], "source", specifier);
      assert.match(source, /^\.\/src\/.+\.ts$/, specifier);
      const resolved = require.resolve(specifier);
      assert.equal(resolved, resolve(dirname(path), source));
      assert.ok(existsSync(resolved));
      published[key] = built;
    }
    assert.deepEqual(manifest.publishConfig.exports, published);
  });
}

// Compile outside the package tsconfigs so the host does not inherit Stack's
// noUncheckedIndexedAccess or ambient Node types.
if (all) {
  void test("the README host can typecheck linked packages without a build", () => {
    const readme = readFileSync("README.md", "utf8");
    const config = readme.match(/<!-- source-consumer-tsconfig -->\s*```json\r?\n([^`]+)```/);
    assert.ok(config, "Missing source consumer tsconfig in README.md");
    const host = mkdtempSync(resolve("node_modules/stack-source-host-"));
    try {
      mkdirSync(join(host, "node_modules", "@makerkit"), { recursive: true });
      for (const path of paths) {
        const { name } = readJson(path);
        symlinkSync(resolve(dirname(path)), join(host, "node_modules", name), "junction");
      }
      writeFileSync(join(host, "tsconfig.json"), config[1]);
      writeFileSync(
        join(host, "app.mts"),
        [
          'import { mapFields } from "@makerkit/workflows-core";',
          'import { postgresAdapter } from "@makerkit/booking-postgres";',
          'import { memoryAdapter } from "@makerkit/booking/memory";',
          "export { mapFields, postgresAdapter, memoryAdapter };",
        ].join("\n"),
      );
      function checkHost(...options) {
        const result = spawnSync(
          resolve("node_modules/.bin/tsc"),
          ["-p", host, "--pretty", "false", "--listFiles", ...options],
          { encoding: "utf8" },
        );
        if (result.error) throw result.error;
        assert.equal(result.status, 0, result.stdout + result.stderr);
        const files = new Set(
          result.stdout
            .trim()
            .split(/\r?\n/)
            .map((file) => resolve(file)),
        );
        for (const path of [
          "workflows/packages/core/src/index.ts",
          "booking/packages/postgres/src/index.ts",
          "booking/packages/booking/src/memory.ts",
        ]) {
          assert.ok(files.has(resolve("libraries", path)), path);
        }
      }

      checkHost();
      // Workers supply their own web APIs, including TextEncoder and Web Crypto.
      const workers = createRequire(
        resolve("libraries/workflows/packages/cloudflare/package.json"),
      );
      checkHost(
        "--lib",
        "ES2024",
        "--types",
        workers.resolve("@cloudflare/workers-types/index.d.ts"),
      );
    } finally {
      rmSync(host, { recursive: true, force: true });
    }
  });
}
