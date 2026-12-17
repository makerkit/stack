import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "sdk-consumer-"));

/** Packs a workspace package into `directory` and returns the tarball's file name. */
function pack(name) {
  const before = new Set(readdirSync(directory));
  execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", directory], {
    stdio: "inherit",
  });
  const tarball = readdirSync(directory).find((file) => file.endsWith(".tgz") && !before.has(file));
  if (!tarball) throw new Error(`The ${name} tarball is missing`);
  return `file:./${tarball}`;
}

try {
  const imports = pack("@makerkit/imports");
  // Unpublished: resolve the runtime dependency from its own tarball.
  const kit = pack("@makerkit/stack-kit");

  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: { "@makerkit/imports": imports, "@makerkit/stack-kit": kit },
    }),
  );
  writeFileSync(
    join(directory, "pnpm-workspace.yaml"),
    `overrides:\n  "@makerkit/stack-kit": "${kit}"\n`,
  );
  execFileSync("pnpm", ["install", "--offline", "--ignore-scripts"], {
    cwd: directory,
    stdio: "inherit",
  });

  const consumer = [
    'import assert from "node:assert/strict";',
    'import { createImports, defineImport, dependencyOrder, isImportsError } from "@makerkit/imports";',
    'import { migrations, postgresImportsStore } from "@makerkit/imports/postgres";',
    'import { reconcileMigration } from "@makerkit/imports/migration";',
    'assert.deepEqual(dependencyOrder({ child: ["parent"], parent: [] }), ["parent", "child"]);',
    'assert.equal(migrations.defaultSchema, "imports");',
    'assert.equal(typeof createImports, "function");',
    'assert.equal(typeof postgresImportsStore, "function");',
    'assert.equal(typeof reconcileMigration, "function");',
    "try { defineImport({ revision: '', entities: {} }); assert.fail(); }",
    "catch (error) { assert.ok(isImportsError(error, 'DEFINITION_INVALID')); }",
  ].join("\n");
  execFileSync(process.execPath, ["--input-type=module", "--eval", consumer], {
    cwd: directory,
    stdio: "inherit",
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
