import pg from "pg";
import postgres from "postgres";
import { expect, test } from "vite-plus/test";
import { sqlSession } from "../../src/sql/index.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "../../src/sql/index.ts";
import { fromPg } from "../../src/sql/pg.ts";
import { fromPostgresJs } from "../../src/sql/postgres-js.ts";
import { databaseUrl, describeWithDatabase } from "./environment.ts";

/** The identities of a transaction, its savepoint, and a second transaction held open with it. */
async function identities(executor: TransactionalSqlExecutor) {
  const second = Promise.withResolvers<object | undefined>();
  const held = Promise.withResolvers<void>();
  // Two transactions open at once must be on two connections.
  const other = executor.transaction(async (tx) => {
    second.resolve(tx[sqlSession]);
    await held.promise;
  });
  const first = await executor.transaction(async (tx: SqlExecutor) => {
    const savepoint = await tx.savepoint!(async (inner) => inner[sqlSession]);
    return { tx: tx[sqlSession], savepoint, other: await second.promise };
  });
  held.resolve();
  await other;
  return first;
}

describeWithDatabase("session identity", () => {
  test("pg Pool: one identity per borrowed client, none on the pool itself", async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    try {
      const executor = fromPg(pool);
      expect(executor[sqlSession]).toBeUndefined();
      const seen = await identities(executor);
      expect(seen.tx).toBeTypeOf("object");
      expect(seen.tx).not.toBe(pool);
      expect(seen.savepoint).toBe(seen.tx);
      expect(seen.other).toBeTypeOf("object");
      expect(seen.other).not.toBe(seen.tx);
    } finally {
      await pool.end();
    }
  });

  test("pg Client: every executor over one client shares its identity; two clients do not", async () => {
    const clients = [
      new pg.Client({ connectionString: databaseUrl }),
      new pg.Client({ connectionString: databaseUrl }),
    ] as const;
    await Promise.all(clients.map((client) => client.connect()));
    try {
      const executor = fromPg(clients[0]);
      const identity = executor[sqlSession];
      // An opaque token, not the client: holding an executor never hands out the connection.
      expect(identity).not.toBe(clients[0]);
      expect(Object.isFrozen(identity)).toBe(true);
      expect(fromPg(clients[0])[sqlSession]).toBe(identity);
      const seen = await executor.transaction(async (tx) => [
        tx[sqlSession],
        await tx.savepoint!(async (inner) => inner[sqlSession]),
      ]);
      expect(seen[0]).toBe(identity);
      expect(seen[1]).toBe(identity);
      expect(fromPg(clients[1])[sqlSession]).not.toBe(identity);
    } finally {
      await Promise.all(clients.map((client) => client.end()));
    }
  });

  test("postgres.js: one identity per pinned transaction connection, none on the pool", async () => {
    const sql = postgres(databaseUrl!, { max: 2, onnotice: () => undefined });
    try {
      const executor = fromPostgresJs(sql);
      expect(executor[sqlSession]).toBeUndefined();
      const seen = await identities(executor);
      expect(seen.tx).toBeTypeOf("object");
      expect(Object.isFrozen(seen.tx)).toBe(true);
      expect(seen.savepoint).toBe(seen.tx);
      expect(seen.other).toBeTypeOf("object");
      expect(seen.other).not.toBe(seen.tx);
    } finally {
      await sql.end();
    }
  });

  test("nested savepoints carry their transaction's token on pg and postgres.js", async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const sql = postgres(databaseUrl!, { max: 1, onnotice: () => undefined });
    try {
      for (const executor of [fromPg(pool), fromPostgresJs(sql)]) {
        await executor.transaction(async (tx) => {
          const deep = await tx.savepoint!((a) => a.savepoint!(async (b) => b[sqlSession]));
          expect(deep).toBe(tx[sqlSession]);
        });
      }
    } finally {
      await pool.end();
      await sql.end();
    }
  });

  test("a token kept after its transaction cannot touch the next borrower of the client", async () => {
    // With the client as identity, a stale `ROLLBACK` through it silently aborted the next
    // transaction on that pooled client, whose COMMIT then kept only its later writes.
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    try {
      await pool.query("CREATE TEMPORARY TABLE session_leak (n int)");
      const executor = fromPg(pool);
      let leaked: SqlExecutor[typeof sqlSession];
      await executor.transaction(async (tx) => {
        leaked = tx[sqlSession];
      });
      expect(JSON.stringify(leaked)).toBe("{}");
      expect((leaked as { query?: unknown }).query).toBeUndefined();
      await executor.transaction(async (tx) => {
        await tx.query("INSERT INTO session_leak VALUES (1)", []);
        await tx.query("INSERT INTO session_leak VALUES (2)", []);
      });
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM session_leak");
      expect(rows[0].n).toBe(2);
    } finally {
      await pool.end();
    }
  });
});
