import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vite-plus/test";
import {
  assertReadCommitted,
  isInTransaction,
  runOnSession,
  sqlSession,
  withSerializedSavepoint,
} from "../../src/sql/index.ts";
import type { SqlExecutor } from "../../src/sql/index.ts";
import type { OpenDatabase, OpenDatabaseFn } from "./database.ts";
import { barrier, SchemaJanitor } from "./database.ts";

export interface ExecutorSuiteOptions {
  /**
   * Whether the driver itself rejects a transaction after any failed statement (postgres.js)
   * rather than reaching COMMIT, which then yields TRANSACTION_ROLLED_BACK.
   */
  readonly failsOnStatementError?: boolean;
}

/** Registers SqlExecutor contract tests for one driver adapter. */
export function executorSuite(
  label: string,
  open: OpenDatabaseFn,
  options: ExecutorSuiteOptions = {},
): void {
  describe(`executor (${label})`, () => {
    let database: OpenDatabase;
    const janitor = new SchemaJanitor();
    let table: string;

    async function ids(executor: SqlExecutor = database.executor): Promise<string[]> {
      const { rows } = await executor.query<{ id: string }>(
        `SELECT id FROM ${table} ORDER BY id`,
        [],
      );
      return rows.map((row) => row.id);
    }

    beforeAll(async () => {
      database = await open();
      const schema = janitor.name("kit_exec");
      table = `"${schema}".item`;
      await database.executor.query(
        `CREATE SCHEMA "${schema}"; CREATE TABLE ${table} (id text PRIMARY KEY)`,
        [],
      );
    });

    beforeEach(async () => {
      await database.executor.query(`DELETE FROM ${table}`, []);
    });

    afterAll(async () => {
      await janitor.drop(database.executor);
      await database.close();
    });

    test("binds parameters and returns rows", async () => {
      const { rows } = await database.executor.query<{ a: number; b: string; c: null }>(
        "SELECT $1::int AS a, $2::text AS b, $3::text AS c",
        [1, "x'); DROP TABLE x; --", null],
      );
      expect(rows).toEqual([{ a: 1, b: "x'); DROP TABLE x; --", c: null }]);
    });

    test("runs several statements without parameters and returns the last one's rows", async () => {
      const { rows } = await database.executor.query<{ id: string }>(
        `INSERT INTO ${table} (id) VALUES ('a'); INSERT INTO ${table} (id) VALUES ('b'); SELECT id FROM ${table} ORDER BY id`,
        [],
      );
      expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
    });

    test("a transaction commits and resolves with the callback's value, arrays included", async () => {
      const value = await database.executor.transaction(async (tx) => {
        await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["a"]);
        return ["kept", "as", "array"];
      });
      expect(value).toEqual(["kept", "as", "array"]);
      expect(await ids()).toEqual(["a"]);
    });

    test("a callback error rolls back and propagates unchanged", async () => {
      const failure = new Error("application failure");
      const outcome = database.executor.transaction(async (tx) => {
        await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["a"]);
        throw failure;
      });
      await expect(outcome).rejects.toBe(failure);
      expect(await ids()).toEqual([]);
    });

    test("an aborted transaction whose error was swallowed does not report success", async () => {
      const outcome = database.executor.transaction(async (tx) => {
        await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["a"]);
        await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["a"]).catch(() => undefined);
        return "looks fine";
      });
      if (options.failsOnStatementError) {
        await expect(outcome).rejects.toMatchObject({ code: "23505" });
      } else {
        await expect(outcome).rejects.toMatchObject({ code: "TRANSACTION_ROLLED_BACK" });
      }
      expect(await ids()).toEqual([]);
    });

    test("a transaction-bound executor refuses use after the callback settles", async () => {
      let leaked: SqlExecutor | undefined;
      await database.executor.transaction(async (tx) => {
        leaked = tx;
      });
      await expect(leaked!.query("SELECT 1", [])).rejects.toMatchObject({
        code: "TRANSACTION_CLOSED",
      });
    });

    test("a failed savepoint rolls back only its own work", async () => {
      await database.executor.transaction(async (tx) => {
        await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["outer"]);
        const failure = new Error("inner failure");
        await expect(
          tx.savepoint!(async (savepoint) => {
            await savepoint.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["inner"]);
            // A failed statement inside the savepoint must not abort the outer transaction.
            await savepoint.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["inner"]);
            throw failure;
          }),
        ).rejects.toMatchObject({ code: "23505" });
        await expect(tx.savepoint!(async () => Promise.reject(failure))).rejects.toBe(failure);
        await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["after"]);
      });
      expect(await ids()).toEqual(["after", "outer"]);
    });

    test("savepoints nest, release on success and keep their values", async () => {
      const value = await database.executor.transaction(async (tx) =>
        tx.savepoint!(async (first) => {
          await first.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["first"]);
          await first.savepoint!(async (second) => {
            await second.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["second"]);
            throw new Error("undo second only");
          }).catch(() => undefined);
          return first.savepoint!(async (third) => {
            await third.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["third"]);
            return [3];
          });
        }),
      );
      expect(value).toEqual([3]);
      expect(await ids()).toEqual(["first", "third"]);
    });

    test("a savepoint executor refuses use after the savepoint settles", async () => {
      await database.executor.transaction(async (tx) => {
        let leaked: SqlExecutor | undefined;
        await tx.savepoint!(async (savepoint) => {
          leaked = savepoint;
        });
        await expect(leaked!.query("SELECT 1", [])).rejects.toMatchObject({
          code: "TRANSACTION_CLOSED",
        });
      });
    });

    test("a savepoint still running when its transaction settles is closed with it", async () => {
      const resume = barrier();
      let late: Promise<unknown> = Promise.resolve();
      await database.executor.transaction(async (tx) => {
        // Not awaited: the callback settles while the savepoint is still open.
        late = tx.savepoint!(async (savepoint) => {
          await resume.promise;
          return savepoint.query(`INSERT INTO ${table} (id) VALUES ($1)`, ["late"]);
        }).then(
          () => "resolved",
          (error: unknown) => error,
        );
      });
      resume.open();
      expect(await late).toMatchObject({ code: "TRANSACTION_CLOSED" });
      expect(await ids()).toEqual([]);
    });

    test.each([
      ["rejects after a failed query", true, "reject"],
      ["rejects without a failed query", false, "reject"],
      ["resolves after a failed query", true, "resolve"],
      ["resolves without a failed query", false, "resolve"],
    ] as const)(
      "a savepoint callback that %s after its transaction settled reports TRANSACTION_CLOSED, with the callback's error as its only possible cause",
      async (_label, failQuery, settle) => {
        const queried = barrier();
        const resume = barrier();
        const failure = new Error("callback failure after its transaction settled");
        let late: Promise<unknown> = Promise.resolve();
        await database.executor
          .transaction(async (tx) => {
            // Not awaited: the callback settles while the savepoint is still open.
            late = tx.savepoint!(async (savepoint) => {
              if (failQuery) await savepoint.query("SELECT 1/0", []).catch(() => undefined);
              queried.open();
              await resume.promise;
              if (settle === "reject") throw failure;
              return "late value";
            }).then(
              () => "resolved",
              (error: unknown) => error,
            );
            await queried.promise;
          })
          // A failed query aborts the transaction, which then rolls back.
          .catch(() => undefined);
        resume.open();
        const outcome = await late;
        expect(outcome).toMatchObject({ code: "TRANSACTION_CLOSED" });
        // A late resolve abandons nothing, so no driver error leaks in as the cause.
        expect((outcome as Error).cause).toBe(settle === "reject" ? failure : undefined);
      },
    );

    test("a failed savepoint cannot roll back a queued sibling on a wrapper of the same session", async () => {
      await database.executor.transaction(async (tx) => {
        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const wrapped = { [sqlSession]: tx[sqlSession], query: tx.query.bind(tx) };
        const failed = withSerializedSavepoint(tx, async (inner) => {
          await runOnSession(inner, () =>
            inner.query(`INSERT INTO ${table} VALUES ('discard')`, []),
          );
          entered.resolve();
          await finish.promise;
          throw new Error("refused");
        });
        await entered.promise;
        const sibling = runOnSession(wrapped, () =>
          wrapped.query(`INSERT INTO ${table} VALUES ('keep')`, []),
        );
        finish.resolve();
        await expect(failed).rejects.toThrow("refused");
        await sibling;
        await expect(
          withSerializedSavepoint(wrapped, async (inner) => {
            await inner.query(`INSERT INTO ${table} VALUES ('discard too')`, []);
            throw new Error("wrapped");
          }),
        ).rejects.toThrow("wrapped");
      });
      expect(await ids()).toEqual(["keep"]);
    });

    test("session work through wrappers and native child savepoints can finish inside the parent", async () => {
      await database.executor.transaction((tx) =>
        withSerializedSavepoint(tx, async (inner) => {
          const wrapped = { [sqlSession]: inner[sqlSession], query: inner.query.bind(inner) };
          await runOnSession(wrapped, () => wrapped.query(`INSERT INTO ${table} VALUES ('a')`, []));
          await inner.savepoint!(async (child) => {
            await runOnSession(child, () => child.query(`INSERT INTO ${table} VALUES ('b')`, []));
          });
        }),
      );
      expect(await ids()).toEqual(["a", "b"]);
    });

    test("query-only wrappers distinguish autocommit from a transaction at any isolation level", async () => {
      const wrap = (db: SqlExecutor) => ({ query: db.query.bind(db) });
      expect(await isInTransaction(wrap(database.executor))).toBe(false);
      const closed = await database.executor.transaction(async (tx) => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", []);
        expect(await isInTransaction(wrap(tx))).toBe(true);
        return wrap(tx);
      });
      await expect(isInTransaction(closed)).rejects.toMatchObject({ code: "TRANSACTION_CLOSED" });
    });

    test("assertReadCommitted refuses an executor outside a transaction", async () => {
      // Each autocommit statement releases its row locks, so READ COMMITTED buys nothing.
      await expect(assertReadCommitted(database.executor)).rejects.toMatchObject({
        code: "UNSUPPORTED_ISOLATION",
        details: { isolation: null, reason: "no_transaction" },
      });
      await database.executor.transaction(async (tx) => {
        await expect(
          tx.savepoint!(async (savepoint) => assertReadCommitted(savepoint)),
        ).resolves.toBeUndefined();
      });
    });

    test("assertReadCommitted accepts the default and refuses stricter isolation", async () => {
      await database.executor.transaction(async (tx) => {
        await expect(assertReadCommitted(tx)).resolves.toBeUndefined();
      });
      await database.executor.transaction(async (tx) => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", []);
        await expect(assertReadCommitted(tx)).rejects.toMatchObject({
          code: "UNSUPPORTED_ISOLATION",
          details: { isolation: "serializable", reason: "isolation_level" },
        });
      });
    });
  });
}
