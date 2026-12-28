import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { findPublishedManifests, readJson } from "./workspace.mjs";

// Node resolves self-references through exports, even in a checkout with no dist directory.
const paths = process.argv.includes("--all")
  ? findPublishedManifests("libraries")
  : ["package.json"];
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
