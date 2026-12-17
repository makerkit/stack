import { Pool } from "pg";
import type { Client } from "pg";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import { inject } from "vite-plus/test";
import { getWorkerDatabaseUrl, withClient } from "../worker-databases.ts";

/** Adapter-specific setup for the shared real-PostgreSQL load/recovery suite. */
export interface LoadRecoveryTarget<Tx> {
  name: string;
  create(pool: Pool, schema: string): BookingAdapter<Tx>;
  migrate(client: Client, schema: string): Promise<unknown>;
  query(transaction: Tx, statement: string): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface LoadRecoveryRuntime<Tx> {
  adapter: BookingAdapter<Tx>;
  pool: Pool;
  admin: Client;
  schema: string;
}

export function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Polls an observable database/pool condition instead of assuming a scheduling delay. */
export async function waitUntil(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the test condition");
    await new Promise((done) => setTimeout(done, 10));
  }
}

/** Every test runs in a disposable worker database/schema, never the configured base database. */
export async function withLoadRecoveryRuntime<Tx>(
  target: LoadRecoveryTarget<Tx>,
  run: (runtime: LoadRecoveryRuntime<Tx>) => Promise<void>,
  options: {
    connections?: number;
    poolUrl?: (url: string) => string;
  } = {},
): Promise<void> {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (admin) => {
    const schema = "load_recovery";
    await target.migrate(admin, schema);
    const pool = new Pool({
      connectionString: options.poolUrl?.(url) ?? url,
      max: options.connections ?? 4,
      connectionTimeoutMillis: 5_000,
      // Bound broken tests as well as intentionally blocked statements.
      statement_timeout: 10_000,
    });
    const poolErrors: unknown[] = [];
    pool.on("error", (error) => poolErrors.push(error));
    try {
      await run({ adapter: target.create(pool, schema), pool, admin, schema });
      if (poolErrors.length > 0)
        throw new Error("Unexpected idle pool error", { cause: poolErrors[0] });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  });
}
