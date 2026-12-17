import { randomUUID } from "node:crypto";
import { Client } from "pg";

// A browser run installs into `forms_e2e_run_<id>` and `vendor_demo_e2e_run_<id>`. The `run_`
// marker cannot occur in the 16 hex digits of the unmarked names earlier runs used, so a sweep
// never mistakes those, or any other schema, for one of its own.
const runSchemaName = /^(?:forms|vendor_demo)_e2e_run_([0-9a-f]{16})$/;

export function createRunId(): string {
  return randomUUID().replaceAll("-", "").slice(0, 16);
}

export function runSchemaNames(runId: string): readonly [forms: string, demo: string] {
  return [`forms_e2e_run_${runId}`, `vendor_demo_e2e_run_${runId}`];
}

export function isRunSchema(name: string): boolean {
  return runSchemaName.test(name);
}

export interface RunLock {
  /** Idempotent. Ending the session releases the lock, as a dying process does. */
  release(): Promise<void>;
}

// A run that lost its lock session would look dead to every other run's sweep, which would
// drop its schemas under it. Stop the process rather than keep running unprotected.
function stopOnLostLock(error?: Error): never {
  console.error(
    `The browser run lost its schema lock connection${error ? `: ${error.message}` : "."}`,
  );
  process.exit(1);
}

// A run is live while a session holds its advisory lock, however long it lasts (`--ui` and
// `--debug` runs included) and whatever the clocks of the hosts sharing the database say.
export const lockKey = (runId: string) => `vendor-intake-e2e:${runId}`;

/** Holds the run's session-level advisory lock on a dedicated connection until released. */
export async function holdRunLock(connectionString: string, runId: string): Promise<RunLock> {
  // Keepalive notices a dead peer on an idle connection, so a lost lock stops the run soon.
  const client = new Client({
    connectionString,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey(runId)]);
  } catch (error) {
    await client.end();
    throw error;
  }
  let released = false;
  client.on("error", (error) => {
    if (!released) stopOnLostLock(error);
  });
  client.on("end", () => {
    if (!released) stopOnLostLock();
  });
  return {
    async release() {
      if (released) return;
      released = true;
      await client.end();
    },
  };
}

/**
 * Drops the schemas of runs that no longer hold their lock: Playwright skips the teardown when
 * the dev server exits early or a run is interrupted. A live run keeps its lock, so the
 * sweep's own attempt to take it fails and its schemas stay. The current run, named in
 * `FIELDWORK_E2E_RUN`, is skipped whether or not this process holds its lock.
 */
export async function sweepDeadRunSchemas(connectionString: string): Promise<void> {
  const currentRun = process.env.FIELDWORK_E2E_RUN;
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string }>(
      String.raw`SELECT nspname AS name FROM pg_namespace WHERE nspname LIKE '%\_e2e\_run\_%'`,
    );
    const runIds = new Set(rows.flatMap(({ name }) => runSchemaName.exec(name)?.[1] ?? []));
    runIds.delete(currentRun ?? "");
    for (const runId of runIds) {
      const { rows: taken } = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
        [lockKey(runId)],
      );
      if (!taken[0]?.locked) continue;
      try {
        for (const schema of runSchemaNames(runId)) {
          await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
      } finally {
        await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey(runId)]);
      }
    }
  } finally {
    await client.end();
  }
}

/** Drops this run's own schemas, named in playwright.config.ts, and never another name. */
export async function dropRunSchemas(connectionString: string): Promise<void> {
  const schemas = [process.env.FIELDWORK_DEMO_SCHEMA, process.env.FIELDWORK_FORMS_SCHEMA].filter(
    (name): name is string => name !== undefined && isRunSchema(name),
  );
  const client = new Client({ connectionString });
  await client.connect();
  try {
    for (const schema of schemas) await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await client.end();
  }
}

/**
 * Holds the run's lock until the runner process exits. The `--ui` and VS Code test servers
 * tear the global setup down and run it again in one process, and reinstall the schemas each
 * time, so no teardown may release it.
 */
export async function claimRun(connectionString: string, runId: string): Promise<void> {
  await holdRunLock(connectionString, runId);
}
