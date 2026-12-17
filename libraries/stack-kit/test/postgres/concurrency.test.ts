import pg from "pg";
import { afterAll, expect, test } from "vite-plus/test";
import { defineMigrations, migrate } from "../../src/sql/index.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "../../src/sql/index.ts";
import { fromPg } from "../../src/sql/pg.ts";
import { barrier, SchemaJanitor } from "../support/database.ts";
import { databaseUrl, describeWithDatabase } from "./environment.ts";

const marker = "-- kit-concurrency-marker";

const migrations = defineMigrations({
  namespace: "kit_concurrency",
  defaultSchema: "kit_concurrency",
  migrations: [
    { version: 1, name: "0001_init", sql: `${marker}\nCREATE TABLE __SCHEMA__.item (id int);` },
    { version: 2, name: "0002_more", sql: "CREATE TABLE __SCHEMA__.other (id int);" },
  ],
});

/** Pauses the first statement containing the marker until `release` opens. */
function pausing(
  executor: TransactionalSqlExecutor,
  reached: () => void,
  release: Promise<void>,
): TransactionalSqlExecutor {
  const wrap = (tx: SqlExecutor): SqlExecutor => ({
    async query<R>(sql: string, params: readonly unknown[]) {
      if (sql.includes(marker)) {
        reached();
        await release;
      }
      return tx.query<R>(sql, params);
    },
  });
  return {
    query: executor.query.bind(executor),
    transaction: (fn) => executor.transaction((tx) => fn(wrap(tx))),
  };
}

describeWithDatabase("concurrent migrate", () => {
  const janitor = new SchemaJanitor();
  const pools: pg.Pool[] = [];

  function pool(applicationName: string): pg.Pool {
    const created = new pg.Pool({
      connectionString: databaseUrl,
      application_name: applicationName,
      max: 1,
    });
    pools.push(created);
    return created;
  }

  afterAll(async () => {
    await janitor.drop(fromPg(pools[0]!));
    await Promise.all(pools.map((created) => created.end()));
  });

  test("two independent connections serialize on the advisory lock", async () => {
    const schema = janitor.name("kit_lock");
    const waiterName = `${schema}_waiter`;
    const observer = fromPg(pool(`${schema}_observer`));
    const reached = barrier();
    const release = barrier();

    const first = migrate({
      executor: pausing(fromPg(pool(`${schema}_holder`)), reached.open, release.promise),
      migrations,
      schema,
    });
    // The holder owns the locks and is mid-migration.
    await reached.promise;

    const second = migrate({ executor: fromPg(pool(waiterName)), migrations, schema });

    // Deterministic barrier: wait until PostgreSQL reports the waiter blocked on a lock,
    // then check which one. The test timeout only flags a stall; it proves nothing.
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void second.then(markSettled, markSettled);
    let waitEvent: string | undefined;
    while (waitEvent === undefined) {
      expect(settled, "the second migrate finished while the first held the lock").toBe(false);
      const { rows } = await observer.query<{ wait_event: string }>(
        `SELECT wait_event FROM pg_catalog.pg_stat_activity
         WHERE application_name = $1 AND wait_event_type = 'Lock'`,
        [waiterName],
      );
      waitEvent = rows[0]?.wait_event;
      if (waitEvent === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waitEvent).toBe("advisory");

    release.open();
    const [holder, waiter] = await Promise.all([first, second]);

    expect(holder.applied.map((entry) => entry.version)).toEqual([1, 2]);
    // The waiter re-read the ledger after the holder committed and found nothing to do.
    expect(waiter.applied).toEqual([]);
    expect(waiter.version).toBe(2);
    const { rows } = await observer.query<{ version: number }>(
      `SELECT version FROM "${schema}".schema_migrations ORDER BY version`,
      [],
    );
    expect(rows.map((row) => row.version)).toEqual([1, 2]);
  });
});
