import manifest from "@makerkit/booking-postgres/package.json" with { type: "json" };
import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const fixtureDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = fileURLToPath(new URL("../../../", import.meta.url));
const kitCli = join(dirname(require.resolve("drizzle-kit")), "bin.cjs");
const postgresPackage = dirname(require.resolve("@makerkit/booking-postgres/package.json"));
const bin = process.env.STACK_TEST_SOURCE === "1" ? manifest.bin : manifest.publishConfig.bin;
const bookingCli = join(postgresPackage, bin["makerkit-booking"]);

/** Temporary application workspace with real CLI execution and automatic cleanup. */
export interface Workflow {
  directory: string;
  migrations: string;
  useSchema: (name: "app-v1" | "app-v2" | "app-v3" | "unsafe") => Promise<void>;
  kit: (command: "generate" | "migrate" | "push", databaseUrl?: string) => Promise<string>;
  exportBooking: (schema: string) => Promise<void>;
  sqlFiles: () => Promise<string[]>;
  readSql: (name: string) => Promise<string>;
}

/** Uses argv rather than a shell, and keeps connection URLs out of captured CLI errors. */
async function runCli(cli: string, args: string[], directory: string, databaseUrl?: string) {
  const pinnedUrl = databaseUrl === undefined ? undefined : new URL(databaseUrl);
  if (pinnedUrl !== undefined) {
    const options = pinnedUrl.searchParams.get("options") ?? "";
    pinnedUrl.searchParams.set("options", `${options} -csearch_path=public`.trim());
  }

  try {
    const result = await execute(process.execPath, [cli, ...args], {
      cwd: directory,
      env: { ...process.env, US010_DATABASE_URL: pinnedUrl?.toString() ?? "" },
      timeout: 45_000,
      maxBuffer: 4 * 1024 * 1024,
    });

    return result.stdout + result.stderr;
  } catch {
    throw new Error(`US010 ${args[0]} CLI failed; connection details and query output withheld.`);
  }
}

/** Creates an isolated temporary app using the already-installed workspace dependencies. */
export async function withWorkflow(run: (workflow: Workflow) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "booking-us010-workflow-"));
  const migrations = join(directory, "drizzle");
  const config = join(directory, "drizzle.config.cjs");

  try {
    // Keep generated SQL and JSON outside the checkout so concurrent checks never inspect them.
    const dependencies = join(directory, "node_modules");
    await mkdir(join(dependencies, "@makerkit"), { recursive: true });
    await symlink(
      join(packageDirectory, "node_modules/drizzle-orm"),
      join(dependencies, "drizzle-orm"),
    );
    await symlink(packageDirectory, join(dependencies, "@makerkit/booking-drizzle"));

    await copyFile(join(fixtureDirectory, "app-v1.ts"), join(directory, "app-v1.ts"));
    await writeFile(
      config,
      `module.exports = {
  dialect: "postgresql",
  schema: "./app.ts",
  out: "./drizzle",
  schemaFilter: ["public"],
  dbCredentials: { url: process.env.US010_DATABASE_URL },
};\n`,
    );

    await run({
      directory,
      migrations,
      useSchema: (name) =>
        copyFile(join(fixtureDirectory, `${name}.ts`), join(directory, "app.ts")),
      kit: (command, databaseUrl) => {
        const args = [command, "--config", config];
        if (command === "push") args.push("--force");

        return runCli(kitCli, args, directory, databaseUrl);
      },
      exportBooking: async (schema) => {
        await runCli(
          bookingCli,
          ["export", "--drizzle-kit", migrations, "--schema", schema],
          directory,
        );
      },
      sqlFiles: async () => {
        const files = await readdir(migrations);
        return files.filter((name) => name.endsWith(".sql")).sort();
      },
      readSql: (name) => readFile(join(migrations, name), "utf8"),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
