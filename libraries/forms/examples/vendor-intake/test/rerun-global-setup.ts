// The `--ui` and VS Code test servers tear the global setup down and run it again in one
// long-lived process. This drives Playwright's test server the same way and checks that the
// run keeps its schemas and its dev server keeps answering. It starts its own dev server, so
// it runs after the browser suite rather than inside it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { Client } from "pg";
import { lockKey } from "./run-schemas.ts";

interface Status {
  readonly status: string;
}
interface TestServerRunner {
  initialize(options: object): Promise<void>;
  runGlobalSetup(env: readonly [string, string][]): Promise<Status>;
  runGlobalTeardown(): Promise<Status>;
}

const require = createRequire(import.meta.url);
// Playwright exposes its test server only internally; the UI mode drives this same runner.
const playwright = path.dirname(
  require.resolve("playwright/package.json", { paths: [require.resolve("@playwright/test")] }),
);
const { testRunner } = require(path.join(playwright, "lib/runner/index.js")) as {
  testRunner: { TestRunner: new (config: unknown, options: object) => TestServerRunner };
};
const { configLoader } = require(path.join(playwright, "lib/common/index.js")) as {
  configLoader: { resolveConfigLocation(configFile: string): unknown };
};

const connectionString = process.env.STACK_TEST_DATABASE_URL;
assert.ok(connectionString, "Set STACK_TEST_DATABASE_URL.");
const database = new Client({ connectionString });
await database.connect();

async function existingSchemas(): Promise<string[]> {
  const names = [process.env.FIELDWORK_FORMS_SCHEMA, process.env.FIELDWORK_DEMO_SCHEMA];
  const { rows } = await database.query<{ name: string }>(
    "SELECT nspname AS name FROM pg_namespace WHERE nspname = ANY($1::text[])",
    [names],
  );
  return rows.map((row) => row.name);
}

/** Whether another session can take the run's lock, which only a dead run allows. */
async function runLockIsFree(): Promise<boolean> {
  const key = lockKey(process.env.FIELDWORK_E2E_RUN ?? "");
  const { rows } = await database.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
    [key],
  );
  if (!rows[0]?.locked) return false;
  await database.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
  return true;
}

/** Sweeps as another run's process would, without this run's name to skip. */
function sweepFromAnotherRun(): void {
  const env = { ...process.env };
  delete env.FIELDWORK_E2E_RUN;
  const sweep = new URL("run-schemas.ts", import.meta.url).href;
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { sweepDeadRunSchemas } from ${JSON.stringify(sweep)};
       await sweepDeadRunSchemas(process.env.STACK_TEST_DATABASE_URL);`,
    ],
    { env, stdio: "inherit" },
  );
}

const configDir = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const runner = new testRunner.TestRunner(configLoader.resolveConfigLocation(configDir), {});
await runner.initialize({});
let failure: unknown;
try {
  assert.equal((await runner.runGlobalSetup([])).status, "passed");
  // A second setup first tears the previous one down, as re-running setup in the UI does.
  assert.equal((await runner.runGlobalSetup([])).status, "passed");
  assert.equal(await runLockIsFree(), false, "the run still holds its lock");
  sweepFromAnotherRun();
  assert.equal((await existingSchemas()).length, 2, "the run's schemas survive a second setup");
  const response = await fetch(`http://127.0.0.1:${process.env.FIELDWORK_PORT ?? 4175}/api/form`);
  assert.equal(response.status, 200);
} catch (error) {
  failure = error;
}
// Tear down either way, but report the error that came first.
const teardown = await runner.runGlobalTeardown().catch((error: unknown) => ({ error }));
if (failure) throw failure;
if ("error" in teardown) throw teardown.error;
assert.equal(teardown.status, "passed");
assert.deepEqual(await existingSchemas(), [], "the teardown drops the run's schemas");
await database.end();
console.log("A repeated global setup keeps the run's schemas.");
// The run's lock connection keeps the process alive until it exits.
process.exit(0);
