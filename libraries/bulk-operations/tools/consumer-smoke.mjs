// Installs the packed tarball into a fresh directory and uses only public exports. With
// --postgres it also runs the subscriber-tagging proof against STACK_TEST_DATABASE_URL.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const postgres = process.argv.includes("--postgres");
const explicitPack = process.argv.find((argument) => argument.endsWith(".tgz"));
const sdk = "@makerkit/bulk-operations";
const kit = "@makerkit/stack-kit";

if (postgres && !process.env.STACK_TEST_DATABASE_URL) {
  if (process.env.CI) {
    throw new Error(
      "STACK_TEST_DATABASE_URL must point at a disposable PostgreSQL database in CI.",
    );
  }
  console.warn(
    "Skipping the subscriber-tagging proof: set STACK_TEST_DATABASE_URL, for example " +
      "STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm test:postgres",
  );
  process.exit(0);
}

const directory = mkdtempSync(join(tmpdir(), "bulk-sdk-consumer-"));

function pack(name) {
  const before = new Set(readdirSync(directory));
  execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", directory], {
    cwd: root,
    stdio: "inherit",
  });
  const tarball = readdirSync(directory).find((file) => file.endsWith(".tgz") && !before.has(file));
  if (!tarball) throw new Error(`The ${name} tarball is missing`);
  return tarball;
}

try {
  let tarball;
  if (explicitPack) {
    tarball = "bulk-operations.tgz";
    cpSync(resolve(explicitPack), join(directory, tarball));
  } else {
    tarball = pack(sdk);
  }
  // The SDK depends on the unpublished workspace kit: install its tarball in its place.
  const kitTarball = pack(kit);

  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        [sdk]: `file:./${tarball}`,
        [kit]: `file:./${kitTarball}`,
        ...(postgres ? { pg: "8.23.1" } : {}),
      },
    }),
  );
  writeFileSync(
    join(directory, "pnpm-workspace.yaml"),
    `overrides:\n  "${kit}": "file:./${kitTarball}"\n`,
  );
  const pnpmArgs = ["install", "--ignore-scripts"];
  if (!postgres) pnpmArgs.push("--offline");
  execFileSync("pnpm", pnpmArgs, { cwd: directory, stdio: "inherit" });

  if (postgres) {
    const demo = join(root, "demos", "subscriber-tagging");
    cpSync(demo, join(directory, "app"), { recursive: true });
    execFileSync(process.execPath, [join(directory, "app", "prove.mjs")], {
      cwd: directory,
      stdio: "inherit",
    });
  } else {
    const consumer = [
      'import assert from "node:assert/strict";',
      'import { existsSync, readFileSync } from "node:fs";',
      'import { createBulkOperations, executeBatch, isBulkOperationsError } from "@makerkit/bulk-operations";',
      'import { migrations, postgresBulkOperationsStore } from "@makerkit/bulk-operations/postgres";',
      'const packageRoot = import.meta.resolve("@makerkit/bulk-operations/package.json");',
      'assert.match(readFileSync(new URL("./README.md", packageRoot), "utf8"), /transaction/i);',
      'assert.equal(existsSync(new URL("./LICENSE", packageRoot)), true);',
      'assert.equal(typeof createBulkOperations, "function");',
      'assert.equal(typeof executeBatch, "function");',
      'assert.equal(typeof isBulkOperationsError, "function");',
      'assert.equal(typeof postgresBulkOperationsStore, "function");',
      'assert.equal(migrations.namespace, "bulk_operations");',
      'assert.doesNotMatch(migrations.migrations.map((m) => m.sql).join(""), /makerkit/i);',
      'assert.throws(() => import.meta.resolve("@makerkit/bulk-operations/schema.sql"));',
    ].join("\n");
    execFileSync(process.execPath, ["--input-type=module", "--eval", consumer], {
      cwd: directory,
      stdio: "inherit",
    });
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
