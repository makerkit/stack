import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { findPublishedManifests, readJson } from "../workspace.mjs";

const paths = findPublishedManifests("libraries");
const config = readJson(".changeset/config.json");

// Run the installed Changesets CLI on copies. A workspace:* edge can quietly turn
// one compatible Stack Kit release into patch releases across the repository.
function versionPackages(changes) {
  const cwd = mkdtempSync(join(tmpdir(), "stack-versions-"));
  const write = (path, data) => writeFileSync(join(cwd, path), JSON.stringify(data));
  try {
    copyFileSync("package.json", join(cwd, "package.json"));
    copyFileSync("pnpm-workspace.yaml", join(cwd, "pnpm-workspace.yaml"));
    mkdirSync(join(cwd, ".changeset"));
    write(".changeset/config.json", { ...config, changelog: false });
    const lines = Object.entries(changes).map(([name, type]) => `"${name}": ${type}`);
    writeFileSync(
      join(cwd, ".changeset/test.md"),
      ["---", ...lines, "---", "", "Test release."].join("\n"),
    );
    for (const path of paths) {
      mkdirSync(join(cwd, dirname(path)), { recursive: true });
      copyFileSync(path, join(cwd, path));
    }
    execFileSync(process.execPath, [resolve("node_modules/@changesets/cli/bin.js"), "version"], {
      cwd,
      encoding: "utf8",
    });
    return paths
      .filter((path) => readJson(join(cwd, path)).version !== readJson(path).version)
      .map((path) => readJson(path).name)
      .sort();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

void test("compatible Stack Kit and Conversations updates leave consumers alone", () => {
  assert.deepEqual(
    versionPackages({ "@makerkit/stack-kit": "minor", "@makerkit/conversations": "minor" }),
    ["@makerkit/conversations", "@makerkit/stack-kit"],
  );
});

for (const family of ["booking", "forms"]) {
  void test(`a ${family} adapter change bumps just its family`, () => {
    const expected = findPublishedManifests("libraries/" + family)
      .map((path) => readJson(path).name)
      .sort();
    assert.deepEqual(versionPackages({ [`@makerkit/${family}-drizzle`]: "patch" }), expected);
  });
}

void test("an incompatible Conversations update also releases Shared Inbox", () => {
  assert.deepEqual(versionPackages({ "@makerkit/conversations": "major" }), [
    "@makerkit/conversations",
    "@makerkit/shared-inbox",
  ]);
});
