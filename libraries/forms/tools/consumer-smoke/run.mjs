import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./workflow.mts.txt", import.meta.url));

function run(command, args, cwd = root) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function manifestAt(path) {
  return JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
}

function packForms(archives) {
  const dependencies = {};
  const directories = ["core", "forms", "client", "postgres", "drizzle", "testing"].map(
    (directory) => join(root, "packages", directory),
  );
  // Forms depends on the shared kit, which is packed from its own library directory.
  directories.push(join(root, "..", "stack-kit"));
  for (const path of directories) {
    const { name, version } = manifestAt(path);
    run("pnpm", ["pack", "--pack-destination", archives], path);

    const filename = name.slice(1).replace("/", "-") + "-" + version + ".tgz";
    dependencies[name] = "file:" + join(archives, filename);
  }
  return dependencies;
}

function writeConsumer(consumer, packedForms) {
  const dependencies = { ...packedForms };
  const drizzleModules = join(root, "packages", "drizzle", "node_modules");
  for (const peer of ["pg", "drizzle-orm", "@types/pg"]) {
    dependencies[peer] = manifestAt(join(drizzleModules, peer)).version;
  }
  // @makerkit/forms-testing takes PGlite and the Forms packages as peers.
  const pglite = join(root, "packages", "testing", "node_modules", "@electric-sql/pglite");
  dependencies["@electric-sql/pglite"] = manifestAt(pglite).version;
  dependencies["@types/node"] = manifestAt(join(root, "node_modules", "@types/node")).version;

  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies,
    }),
  );
  // Resolve unpublished sibling packages to their artifacts while installing ordinary peers normally.
  writeFileSync(join(consumer, "pnpm-workspace.yaml"), JSON.stringify({ overrides: packedForms }));
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
        noEmitOnError: true,
        types: ["node"],
      },
      include: ["workflow.mts"],
    }),
  );
  copyFileSync(fixture, join(consumer, "workflow.mts"));
}

function checkCustomDriverConsumer(consumer, packedForms, offline) {
  mkdirSync(consumer);
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@makerkit/forms-postgres": packedForms["@makerkit/forms-postgres"] },
    }),
  );
  writeFileSync(join(consumer, "pnpm-workspace.yaml"), JSON.stringify({ overrides: packedForms }));
  writeFileSync(
    join(consumer, "custom-driver.mts"),
    'import { createPostgresStore } from "@makerkit/forms-postgres";\nvoid createPostgresStore;\n',
  );
  installConsumer(consumer, offline);
  run("pnpm", [
    "exec",
    "tsc",
    "--ignoreConfig",
    "--strict",
    "--noEmit",
    "--module",
    "NodeNext",
    "--target",
    "ES2022",
    join(consumer, "custom-driver.mts"),
  ]);
}

function installConsumer(consumer, offline) {
  const args = ["install", "--ignore-scripts"];
  if (offline) {
    const storeDirectory = dirname(
      execFileSync("pnpm", ["store", "path"], {
        cwd: root,
        encoding: "utf8",
      }).trim(),
    );
    args.push("--offline", "--store-dir", storeDirectory, "--package-import-method", "copy");
  }

  run("pnpm", args, consumer);
}

if (!process.env.STACK_TEST_DATABASE_URL) {
  throw new Error("Set STACK_TEST_DATABASE_URL to a disposable PostgreSQL database.");
}

const scratch = mkdtempSync(join(tmpdir(), "forms-consumer-"));
try {
  const archives = join(scratch, "archives");
  const consumer = join(scratch, "consumer");
  mkdirSync(archives);
  mkdirSync(consumer);

  const packedForms = packForms(archives);
  const offline = process.argv.includes("--offline");
  checkCustomDriverConsumer(join(scratch, "custom-driver"), packedForms, offline);
  writeConsumer(consumer, packedForms);
  installConsumer(consumer, offline);
  run("pnpm", ["exec", "tsc", "-p", join(consumer, "tsconfig.json")]);
  run(process.execPath, ["workflow.mjs"], consumer);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
