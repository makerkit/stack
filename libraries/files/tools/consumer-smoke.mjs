// Installs the packed tarball into a fresh directory and uses only public exports. With
// --lifecycle it also runs the transactional lifecycle suite against STACK_TEST_DATABASE_URL.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const lifecycle = process.argv.includes("--lifecycle");
const sdk = "@makerkit/files";
const kit = "@makerkit/stack-kit";

if (lifecycle && !process.env.STACK_TEST_DATABASE_URL) {
  if (process.env.CI) {
    throw new Error(
      "STACK_TEST_DATABASE_URL must point at a disposable PostgreSQL database in CI.",
    );
  }
  console.warn(
    "Skipping the Files lifecycle suite: set STACK_TEST_DATABASE_URL, for example " +
      "STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm test:lifecycle",
  );
  process.exit(0);
}

const directory = mkdtempSync(join(tmpdir(), "files-sdk-consumer-"));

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
  const tarball = pack(sdk);
  // The SDK depends on the unpublished workspace kit: install its tarball in its place.
  const kitTarball = pack(kit);

  const dependencies = { [sdk]: `file:./${tarball}`, [kit]: `file:./${kitTarball}` };
  if (lifecycle) {
    const demo = new URL("../demos/standalone/", import.meta.url);
    dependencies.pg = JSON.parse(
      readFileSync(new URL("package.json", demo), "utf8"),
    ).dependencies.pg;
    for (const name of ["database.mjs", "lifecycle.test.mjs"]) {
      copyFileSync(new URL(name, demo), join(directory, name));
    }
  }
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ private: true, type: "module", dependencies }),
  );
  writeFileSync(
    join(directory, "pnpm-workspace.yaml"),
    `overrides:\n  "${kit}": "file:./${kitTarball}"\n`,
  );
  const installArgs = ["install", "--ignore-scripts"];
  if (process.argv.includes("--offline")) installArgs.push("--offline");
  execFileSync("pnpm", installArgs, { cwd: directory, stdio: "inherit" });

  const consumer = [
    'import assert from "node:assert/strict";',
    'import { existsSync } from "node:fs";',
    'import { createFiles, isFilesError, isStorageError, StorageError } from "@makerkit/files";',
    'import { migrations, postgresFilesStore } from "@makerkit/files/postgres";',
    'import { r2MultipartStorage } from "@makerkit/files/r2";',
    'import { describeFile } from "@makerkit/files/browser";',
    'const packageRoot = import.meta.resolve("@makerkit/files/package.json");',
    'assert.equal(existsSync(new URL("./LICENSE", packageRoot)), true);',
    'assert.equal(existsSync(new URL("./README.md", packageRoot)), true);',
    'const declaration = await describeFile(new File(["hello"], "hello.txt"));',
    'assert.equal(declaration.sha256, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");',
    'assert.equal(typeof createFiles, "function");',
    'assert.equal(typeof postgresFilesStore, "function");',
    'assert.equal(typeof r2MultipartStorage, "function");',
    'assert.equal(isStorageError(new StorageError("STORAGE_REJECTED", "x")), true);',
    'assert.equal(typeof isFilesError, "function");',
    'assert.equal(migrations.namespace, "files");',
    'assert.doesNotMatch(migrations.migrations.map((m) => m.sql).join(""), /makerkit/i);',
  ].join("\n");
  execFileSync(process.execPath, ["--input-type=module", "--eval", consumer], {
    cwd: directory,
    stdio: "inherit",
  });
  if (lifecycle) {
    execFileSync(process.execPath, ["--test", "lifecycle.test.mjs"], {
      cwd: directory,
      stdio: "inherit",
    });
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
