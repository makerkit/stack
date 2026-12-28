import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkVersioned, findUnpublished, release, releaseOptions } from "../publish-release.mjs";
import { checkEntrypoints, checkPackedDependencies, releasePlan } from "../release-pack.mjs";
import { releaseOrder } from "../release-order.mjs";
import { findFiles, findPublishedManifests } from "../workspace.mjs";

void test("Node can run library sources without a TypeScript compiler", () => {
  for (const path of findPublishedManifests("libraries")) {
    for (const file of findFiles(join(dirname(path), "src"), (name) => name.endsWith(".ts"))) {
      assert.doesNotThrow(() => stripTypeScriptTypes(readFileSync(file, "utf8")), file);
    }
  }
});

void test("an adapter follows its Stack peers and their dependencies", () => {
  assert.deepEqual(
    releaseOrder([
      { name: "@makerkit/adapter", peerDependencies: { "@makerkit/service": "^1", pg: "^8" } },
      { name: "@makerkit/service", dependencies: { "@makerkit/core": "1" } },
      { name: "@makerkit/core" },
    ]),
    ["@makerkit/core", "@makerkit/service", "@makerkit/adapter"],
  );
});

void test("an incomplete or cyclic release fails before any package is published", () => {
  const service = { name: "@makerkit/service", dependencies: { "@makerkit/core": "1" } };
  assert.throws(() => releaseOrder([service]), /Missing release dependency/);
  assert.throws(
    () =>
      releaseOrder([
        service,
        {
          name: "@makerkit/core",
          dependencies: { "@makerkit/service": "1" },
        },
      ]),
    /Circular package dependency/,
  );
});

void test("a release refuses missing runtime, declaration or CLI files", () => {
  const manifest = {
    name: "@makerkit/example",
    exports: { ".": { types: "./dist/index.d.mts", default: "./dist/index.mjs" } },
    bin: { example: "dist/cli.mjs" },
  };
  const entries = ["package/dist/index.d.mts", "package/dist/index.mjs", "package/dist/cli.mjs"];
  for (const omitted of entries) {
    const files = new Set(entries.filter((file) => file !== omitted));
    assert.throws(() => checkEntrypoints(manifest, files), /is missing/);
  }
  checkEntrypoints(manifest, new Set(entries));
});

void test("a packed release cannot expose workspace sources even if the files are present", () => {
  const files = new Set(["package/src/index.ts", "package/src/cli.ts"]);
  const name = "@makerkit/example";
  const exports = { ".": { source: "./src/index.ts" } };
  const bin = { example: "src/cli.ts" };
  assert.throws(() => checkEntrypoints({ name, exports }, files), /workspace source/);
  assert.throws(() => checkEntrypoints({ name, bin }, files), /workspace source/);
});

void test("packed releases refuse unresolved workspace or catalog dependency versions", () => {
  for (const group of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "devDependencies",
  ]) {
    for (const specifier of ["workspace:*", "workspace:^", "catalog:", "catalog:shared"]) {
      assert.throws(
        () => checkPackedDependencies({ name: "@makerkit/example", [group]: { dep: specifier } }),
        /Unresolved dependency specifier/,
      );
    }
  }
  checkPackedDependencies({
    name: "@makerkit/example",
    dependencies: { "@makerkit/stack-kit": "1.1.0", "@standard-schema/spec": "^1.1.0" },
  });
});

void test("both live modes require an explicit selection and cannot be combined", () => {
  for (const mode of ["--stage", "--publish"]) {
    assert.throws(() => releaseOptions([mode]), /STACK_RELEASE/);
  }
  assert.throws(() => releaseOptions(["--publish", "--stage"], "1.0.0"), /either/);
  assert.throws(() => releaseOptions(["--publish", "--dryrun"], "1.0.0"));
});

void test("package arguments specify the exact release without an environment variable", () => {
  const selection = "@makerkit/core@1.0.0 @makerkit/adapter@1.0.0";
  assert.deepEqual(releaseOptions(["--publish", ...selection.split(" ")]), {
    stage: false,
    dryRun: false,
    unpublished: false,
    selection,
  });
  assert.deepEqual(releaseOptions(["--stage", "--dry-run", ...selection.split(" ")]), {
    stage: true,
    dryRun: true,
    unpublished: false,
    selection,
  });
  assert.throws(() => releaseOptions(["--publish", "@makerkit/core@1.0.0"], selection), /not both/);
});

void test("--unpublished replaces an explicit selection and never merges with one", () => {
  assert.equal(releaseOptions(["--stage", "--unpublished"]).unpublished, true);
  assert.throws(() => releaseOptions(["--stage", "--unpublished", "@makerkit/core"]), /not both/);
  assert.throws(() => releaseOptions(["--stage", "--unpublished"], "@makerkit/core"), /not both/);
});

void test("--unpublished selects new packages and new versions only", async () => {
  const registry = {
    "@makerkit/current": ["1.0.0"],
    "@makerkit/bumped": ["1.0.0"],
    "@makerkit/placeholder": ["0.0.0-stage"],
    "@makerkit/new": [],
  };
  const manifests = [
    { name: "@makerkit/current", version: "1.0.0" },
    { name: "@makerkit/bumped", version: "1.0.1" },
    { name: "@makerkit/placeholder", version: "1.0.0" },
    { name: "@makerkit/new", version: "1.0.0" },
  ];
  assert.deepEqual(await findUnpublished(manifests, async (name) => registry[name]), [
    "@makerkit/bumped@1.0.1",
    "@makerkit/placeholder@1.0.0",
    "@makerkit/new@1.0.0",
  ]);
  await assert.rejects(
    findUnpublished(manifests, async () => {
      throw new Error("registry unavailable");
    }),
    /registry unavailable/,
  );
});

void test("--unpublished refuses a checkout with unapplied changesets", () => {
  checkVersioned(["README.md", "config.json"]);
  assert.throws(() => checkVersioned(["README.md", "quiet-dogs.md"]), /quiet-dogs\.md/);
});

const first = { name: "@makerkit/core", version: "1.0.0", tarball: "LICENSE" };
const second = { name: "@makerkit/adapter", version: "1.0.0", tarball: "README.md" };

void test("offline previews never query the registry or upload packages", () => {
  for (const args of [[], ["--stage", "--dry-run"], ["--publish", "--dry-run"]]) {
    const commands = [];
    release([first], releaseOptions(args), (command) => commands.push(command));
    assert.equal(commands.length, 1);
    const [command] = commands;
    assert.equal(command[0], args.includes("--stage") ? "stage" : "publish");
    assert.ok(command.includes("--offline") && command.includes("--dry-run"));
  }
});

void test("resuming the first release stages only missing packages and never approves them", () => {
  const existing = {
    packageName: first.name,
    version: first.version,
    tag: "latest",
    shasum: createHash("sha1").update(readFileSync(first.tarball)).digest("hex"),
  };
  const options = releaseOptions(["--stage"], "@makerkit/core@1.0.0 @makerkit/adapter@1.0.0");
  const uploads = [];
  function run(command) {
    if (command[0] === "stage" && command[1] === "list") return JSON.stringify([existing]);
    uploads.push(command);
  }
  release([first, second], options, run);
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].slice(0, 3), ["stage", "publish", second.tarball]);
  assert.ok(!uploads[0].includes("--dry-run"));

  existing.shasum = "different";
  assert.throws(() => release([second, first], options, run), /Conflicting staged/);
  assert.equal(uploads.length, 1);
});

void test("an interrupted staging upload stops without trying direct publication", () => {
  const commands = [];
  assert.throws(
    () =>
      release(
        [first, second],
        releaseOptions(["--stage"], "@makerkit/core@1.0.0 @makerkit/adapter@1.0.0"),
        (args) => {
          if (args[1] === "list") return "[]";
          commands.push(args.slice(0, 3));
          throw new Error("offline");
        },
      ),
    /offline/,
  );
  assert.deepEqual(commands, [["stage", "publish", first.tarball]]);
});

void test("the Actions publisher accepts a retry only for identical published bytes", () => {
  const options = releaseOptions(["--publish"], "@makerkit/core@1.0.0");
  let integrity =
    "sha512-" + createHash("sha512").update(readFileSync(first.tarball)).digest("base64");
  function run([command, spec]) {
    if (command === "publish" && spec === first.tarball) throw new Error("already published");
    assert.equal(command, "view");
    assert.equal(spec, first.name + "@" + first.version);
    return integrity;
  }
  release([first], options, run);
  integrity = "different";
  assert.throws(() => release([first], options, run), /already published/);
});

const inventory = [
  {
    name: "@makerkit/forms-drizzle",
    version: "1.3.0",
    dependencies: { "@makerkit/forms": "workspace:^" },
  },
  {
    name: "@makerkit/forms",
    version: "1.3.0",
    dependencies: { "@makerkit/stack-kit": "workspace:^" },
  },
  { name: "@makerkit/stack-kit", version: "1.2.1" },
  { name: "@makerkit/limits", version: "1.3.0" },
];
const families = [["@makerkit/forms", "@makerkit/forms-drizzle"]];

void test("a mixed release expands one family in dependency order and skips unrelated versions", () => {
  assert.deepEqual(
    releasePlan(inventory, families, "@makerkit/forms-drizzle@1.3.0 @makerkit/stack-kit@1.2.1"),
    ["@makerkit/stack-kit", "@makerkit/forms", "@makerkit/forms-drizzle"],
  );
  assert.deepEqual(
    releasePlan(
      inventory,
      families,
      "@makerkit/forms-drizzle @makerkit/stack-kit @makerkit/limits@1.3.0",
    ),
    ["@makerkit/stack-kit", "@makerkit/forms", "@makerkit/forms-drizzle", "@makerkit/limits"],
  );
  assert.deepEqual(releasePlan(inventory, families, "@makerkit/forms@1.3.0"), [
    "@makerkit/forms",
    "@makerkit/forms-drizzle",
  ]);
  assert.deepEqual(releasePlan(inventory, families, "@makerkit/limits@1.3.0"), [
    "@makerkit/limits",
  ]);
});

void test("rejects unknown packages, stale versions and incomplete or inconsistent families", () => {
  for (const selection of [
    "",
    "1.3.0",
    "@makerkit/missing@1.3.0",
    "@makerkit/missing",
    "@makerkit/forms@",
    "@makerkit/forms @makerkit/limits@latest",
    "@makerkit/forms@1.2.0",
    "@makerkit/forms@1.3.0 @makerkit/limits@latest",
  ]) {
    assert.throws(() => releasePlan(inventory, families, selection), /exact/);
  }
  assert.throws(() => releasePlan(inventory.slice(1), families), /fixed group/);
  assert.throws(
    () => releasePlan([{ ...inventory[0], version: "1.2.0" }, ...inventory.slice(1)], families),
    /fixed group/,
  );
  assert.throws(
    () => releasePlan([{ name: "@makerkit/forms", version: "2.0.0-beta.1" }], []),
    /stable/,
  );
});
