import { defineConfig } from "@playwright/test";
import { claimRun, createRunId, runSchemaNames } from "./test/run-schemas.ts";

// Schemas of this run's own for Forms and the demo tables, inherited by the dev server and
// the test workers, so the run neither reads nor drops a developer's install in the same
// database. Workers evaluate this file again and keep the runner's run.
if (process.env.FIELDWORK_E2E_RUN === undefined) {
  const run = createRunId();
  const [formsSchema, demoSchema] = runSchemaNames(run);
  process.env.FIELDWORK_E2E_RUN = run;
  process.env.FIELDWORK_FORMS_SCHEMA ??= formsSchema;
  process.env.FIELDWORK_DEMO_SCHEMA ??= demoSchema;
  // Hold the run's lock before the web server installs the schemas, which happens before the
  // global setup runs. Another run's sweep leaves them alone while the lock is held.
  const connectionString = process.env.STACK_TEST_DATABASE_URL;
  if (connectionString) await claimRun(connectionString, run);
}

const baseURL = `http://127.0.0.1:${process.env.FIELDWORK_PORT ?? 4175}`;
// For a Chromium build other than the one this Playwright version installs.
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

export default defineConfig({
  testDir: "./test",
  globalSetup: "./test/sweep-schemas.ts",
  globalTeardown: "./test/drop-schema.ts",
  workers: 1,
  timeout: 45_000,
  use: {
    baseURL,
    trace: "retain-on-failure",
    ...(executablePath && { launchOptions: { executablePath } }),
  },
  webServer: {
    command: "pnpm dev",
    url: `${baseURL}/api/form`,
    timeout: 30_000,
    // Vite's dev server releases its project lock on SIGINT only. The default SIGKILL leaves the
    // lock behind while the process is being reaped, and a run started right after refuses to
    // start with "Found another Vite dev process".
    gracefulShutdown: { signal: "SIGINT", timeout: 5_000 },
  },
});
