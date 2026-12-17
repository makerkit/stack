import { sql, sqlSession, unsafeRawSql } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, SqlFragment } from "@makerkit/stack-kit/sql";
import { afterEach, beforeEach, describe, expect, expectTypeOf, test } from "vite-plus/test";
import { createBulkOperations, isBulkOperationsError } from "../src/index.ts";
import type { BulkAction, BulkOperationsClient, ItemRow } from "../src/index.ts";
import { createTestBulkOperations } from "../src/testing.ts";
import type { TestBulkOperations } from "../src/testing.ts";

type Refusal = "manual_hold" | "suppressed";

const tagAction: BulkAction<Refusal> = {
  key: "tag",
  version: "1",
  async authorize({ actor }) {
    return actor === "operator";
  },
  async mutate({ tx, tenantId, item, refuse }) {
    const { rows } = await tx.query<{ blocked: boolean; tagged: boolean }>(
      "SELECT blocked, tagged FROM subscriber WHERE workspace = $1 AND id = $2 FOR UPDATE",
      [tenantId, item.recordId],
    );
    const record = rows[0];
    if (!record) return "refused";
    if (record.tagged) return "unchanged";
    await tx.query("UPDATE subscriber SET tagged = true WHERE workspace = $1 AND id = $2", [
      tenantId,
      item.recordId,
    ]);
    // The write above rolls back with the savepoint.
    if (record.blocked) refuse("manual_hold");
    return "changed";
  },
};

const selectAll = (tenantId: string): SqlFragment =>
  sql`SELECT id AS record_id, NULL::text AS expected_version FROM subscriber WHERE workspace = ${tenantId}`;

let bulk: TestBulkOperations<Refusal>;

beforeEach(async () => {
  bulk = await createTestBulkOperations<Refusal>({
    resolveAction: (key, version) =>
      key === tagAction.key && version === tagAction.version ? tagAction : undefined,
  });
  await bulk.executor.query(
    `CREATE TABLE subscriber (workspace text, id text, tagged boolean NOT NULL DEFAULT false,
       blocked boolean NOT NULL DEFAULT false, PRIMARY KEY (workspace, id));
     INSERT INTO subscriber (workspace, id, blocked)
       SELECT 'east', lpad(n::text, 3, '0'), n = 2 FROM generate_series(1, 5) n;
     INSERT INTO subscriber (workspace, id) VALUES ('west', '001');
     UPDATE subscriber SET tagged = true WHERE id = '003'`,
    [],
  );
});

afterEach(async () => {
  await bulk.close();
});

const run = (runId: string, selection: SqlFragment, mode: "queue" | "preview" = "queue") => ({
  runId,
  actorId: "operator",
  action: "tag",
  version: "1",
  mode,
  selection,
  maxItems: 100,
});

describe("joined writes", () => {
  const selection = sql`SELECT n::text AS record_id, NULL::text AS expected_version FROM generate_series(1,2) n`;

  test("a root executor cannot masquerade as the host transaction", () => {
    expect(() => bulk.service.forTenant("east").inTransaction(bulk.executor)).toThrowError(
      expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
    );
  });

  test.each([true, false])(
    "a caught failure rolls back earlier items before retry (native savepoints: %s)",
    async (native) => {
      await bulk.executor.query("CREATE TABLE changes (id text)", []);
      let fail = true;
      const client = createBulkOperations({
        store: bulk.store,
        resolveAction: () => ({
          ...tagAction,
          async mutate({ tx, item }) {
            await tx.query("INSERT INTO changes VALUES ($1)", [item.recordId]);
            if (fail && item.recordId === "2") throw new Error("second item failed");
            return "changed";
          },
        }),
        enqueue: async () => undefined,
      }).forTenant("east");
      const runId = "retry";
      await client.snapshot(run(runId, selection));
      const batch = { runId, expectedDone: 0, batchSize: 2 };
      await bulk.executor.transaction(async (tx) => {
        const bound = client.inTransaction(
          native ? tx : { [sqlSession]: tx[sqlSession], query: tx.query.bind(tx) },
        );
        await expect(bound.batch(batch)).rejects.toThrow("second item failed");
        await tx.query("INSERT INTO changes VALUES ('host')", []);
      });
      expect(await client.report({ runId })).toMatchObject({ done: 0 });
      fail = false;
      expect(await client.batch(batch)).toMatchObject({ status: "done", done: 2 });
      expect((await bulk.executor.query("SELECT id FROM changes ORDER BY id", [])).rows).toEqual([
        { id: "1" },
        { id: "2" },
        { id: "host" },
      ]);
    },
  );

  test("a caught enqueue failure leaves snapshot, confirmation and partial progress retryable", async () => {
    await bulk.executor.query("CREATE TABLE jobs (run_id text, done int)", []);
    let fail = true;
    const east = createBulkOperations({
      store: bulk.store,
      resolveAction: () => tagAction,
      async enqueue({ tx, runId, done }) {
        await tx.query("INSERT INTO jobs VALUES ($1,$2)", [runId, done]);
        if (fail) throw new Error("cannot schedule");
      },
    }).forTenant("east");
    const runId = "preview";
    const queued = run("queue", selection);
    const confirm = { runId, actorId: "operator" };
    const batch = { runId, batchSize: 1, expectedDone: 0 };
    await east.snapshot(run(runId, selection, "preview"));
    await bulk.executor.transaction(async (tx) => {
      const joined = east.inTransaction(tx);
      await expect(joined.snapshot(queued)).rejects.toThrow("cannot schedule");
      await expect(joined.confirm(confirm)).rejects.toThrow("cannot schedule");
      fail = false;
      expect(await joined.confirm(confirm)).toEqual({ status: "confirmed" });
      fail = true;
      await expect(joined.batch(batch)).rejects.toThrow("cannot schedule");
    });
    expect((await bulk.executor.query("SELECT * FROM jobs", [])).rows).toEqual([
      { run_id: runId, done: 0 },
    ]);
    expect(await east.report({ runId })).toMatchObject({ done: 0, remaining: 2 });
    fail = false;
    expect(await east.snapshot(queued)).toMatchObject({ status: "created" });
    expect(await east.batch(batch)).toMatchObject({ status: "more", done: 1 });
  });
});

describe("selection SQL", () => {
  test("an interpolated hostile value is bound, so the table survives", async () => {
    const east = bulk.service.forTenant("east");
    const hostile = "east'; DROP TABLE subscriber; --";
    expect(await east.snapshot(run("hostile", selectAll(hostile)))).toEqual({
      status: "created",
      total: 0,
    });
    const { rows } = await bulk.executor.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM subscriber",
      [],
    );
    expect(rows[0]?.n).toBe(6);
    expect(await east.snapshot(run("bound", selectAll("east")))).toEqual({
      status: "created",
      total: 5,
    });
  });

  test("raw selection text is refused unless wrapped by the named escape hatch", async () => {
    const east = bulk.service.forTenant("east");
    const raw = { sql: "SELECT id AS record_id, NULL AS expected_version FROM subscriber" };
    await expect(
      east.snapshot({ ...run("raw", raw as unknown as SqlFragment) }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { path: "selection" } });
    const trusted = unsafeRawSql(
      "SELECT id AS record_id, NULL::text AS expected_version FROM subscriber WHERE workspace = 'east'",
    );
    expect(await east.snapshot(run("trusted", trusted))).toEqual({ status: "created", total: 5 });
  });

  test("a selection over its cap throws TOO_MANY_ITEMS and creates nothing", async () => {
    const east = bulk.service.forTenant("east");
    await expect(
      east.snapshot({ ...run("capped", selectAll("east")), maxItems: 4 }),
    ).rejects.toSatisfy((error: unknown) => isBulkOperationsError(error, "TOO_MANY_ITEMS"));
    await expect(east.report({ runId: "capped" })).rejects.toSatisfy((error: unknown) =>
      isBulkOperationsError(error, "NOT_FOUND"),
    );
    expect(await east.snapshot(run("capped", selectAll("east")))).toMatchObject({
      status: "created",
    });
    expect(await east.snapshot(run("capped", selectAll("east")))).toEqual({
      status: "already_exists",
    });
  });
});

describe("confirm", () => {
  test("returns confirmed then already_confirmed, and throws NOT_FOUND and FORBIDDEN", async () => {
    const east = bulk.service.forTenant("east");
    await east.snapshot(run("review", selectAll("east"), "preview"));
    expect(bulk.deliveries).toEqual([]);
    await expect(east.confirm({ runId: "missing", actorId: "operator" })).rejects.toSatisfy(
      (error: unknown) => isBulkOperationsError(error, "NOT_FOUND"),
    );
    await expect(
      bulk.service.forTenant("west").confirm({ runId: "review", actorId: "operator" }),
    ).rejects.toSatisfy((error: unknown) => isBulkOperationsError(error, "NOT_FOUND"));
    await expect(east.confirm({ runId: "review", actorId: "another" })).rejects.toSatisfy(
      (error: unknown) => isBulkOperationsError(error, "FORBIDDEN"),
    );
    expect(await east.confirm({ runId: "review", actorId: "operator" })).toEqual({
      status: "confirmed",
    });
    expect(await east.confirm({ runId: "review", actorId: "operator" })).toEqual({
      status: "already_confirmed",
    });
    expect(bulk.deliveries).toEqual([{ tenantId: "east", runId: "review", done: 0 }]);
  });
});

describe("batch", () => {
  test("settles typed refusals, rolls back non-changes and pages items with a cursor", async () => {
    const east = bulk.service.forTenant("east");
    await east.snapshot(run("tag", selectAll("east")));
    const first = await east.batch({ runId: "tag", expectedDone: 0, batchSize: 3 });
    expect(first).toMatchObject({ status: "more", done: 3 });
    expect(await east.batch({ runId: "tag", expectedDone: 0, batchSize: 3 })).toEqual({
      status: "idle",
    });
    expect(await east.batch({ runId: "tag", expectedDone: 3, batchSize: 3 })).toMatchObject({
      status: "done",
      done: 5,
    });
    expect(bulk.deliveries.map(({ done }) => done)).toEqual([0, 3]);
    expect(await east.report({ runId: "tag" })).toMatchObject({
      status: "done",
      remaining: 0,
      changed: 3,
      unchanged: 1,
      refused: 1,
      stale: 0,
    });

    const page = await east.items({ runId: "tag", limit: 2 });
    expect(page.items.map((item) => item.recordId)).toEqual(["001", "002"]);
    expect(page.items[1]).toEqual({
      recordId: "002",
      expectedVersion: null,
      outcome: "refused",
      code: "manual_hold",
    });
    const rest = await east.items({ runId: "tag", limit: 5, cursor: page.nextCursor });
    expect(rest.items.map((item) => item.recordId)).toEqual(["003", "004", "005"]);
    expect(rest.nextCursor).toBeNull();
    const { rows } = await bulk.executor.query<{ id: string }>(
      "SELECT id FROM subscriber WHERE tagged ORDER BY id",
      [],
    );
    expect(rows.map((row) => row.id)).toEqual(["001", "003", "004", "005"]);
    expectTypeOf(page.items).toEqualTypeOf<readonly ItemRow<Refusal>[]>();
  });

  test("the adapter's savepoint helper rolls back an item on an executor without savepoint()", async () => {
    const east = bulk.service.forTenant("east");
    await east.snapshot(run("plain", selectAll("east")));
    const result = await bulk.executor.transaction(async (tx) => {
      // The README's wrapper recipe: only query, plus the session identity copied from the
      // connection's executor. The adapter issues SAVEPOINT itself.
      const plain: SqlExecutor = {
        query: (text, params) => tx.query(text, params),
        [sqlSession]: tx[sqlSession],
      };
      return east.inTransaction(plain).batch({ runId: "plain", expectedDone: 0, batchSize: 5 });
    });
    expect(result).toMatchObject({ status: "done", done: 5 });
    const { rows } = await bulk.executor.query<{ id: string }>(
      "SELECT id FROM subscriber WHERE workspace = 'east' AND NOT tagged",
      [],
    );
    expect(rows.map((row) => row.id)).toEqual(["002"]);
  });

  // Two bare wrappers over one transaction cannot be told apart from two connections. Queued
  // per object, "b" released into "a"'s savepoint, "a" rolled back, and "b" settled `changed`
  // with its write gone. null fell back the same way; a string or number made the queue throw a
  // bare TypeError after the batch had started.
  test.each([
    ["missing", undefined],
    ["null", null],
    ["a string", "connection-1"],
    ["a number", 1],
  ])(
    "a bound executor whose session identity is %s throws UNIDENTIFIED_SESSION before any SQL",
    async (_, identity) => {
      const east = bulk.service.forTenant("east");
      await east.snapshot(run("a", selectAll("east")));
      const queries: string[] = [];
      const outcome = await bulk.executor.transaction(async (tx) => {
        const bare = {
          ...(identity === undefined ? {} : { [sqlSession]: identity }),
          query(text: string, params: readonly unknown[]) {
            queries.push(text);
            return tx.query(text, params);
          },
        } as unknown as SqlExecutor;
        return east
          .inTransaction(bare)
          .batch({ runId: "a", expectedDone: 0, batchSize: 5 })
          .catch((error: unknown) => error);
      });
      expect(isBulkOperationsError(outcome, "UNIDENTIFIED_SESSION")).toBe(true);
      expect(queries).toEqual([]);
      expect(await east.report({ runId: "a" })).toMatchObject({ done: 0, status: "running" });
    },
  );

  test("batches sharing one transaction run in sequence and both settle", async () => {
    const east = bulk.service.forTenant("east");
    await east.snapshot(run("a", selectAll("east")));
    await east.snapshot(run("b", selectAll("east")));
    const results = await bulk.executor.transaction(async (tx) => {
      const bound = east.inTransaction(tx);
      return Promise.all([
        bound.batch({ runId: "a", expectedDone: 0, batchSize: 5 }),
        bound.batch({ runId: "b", expectedDone: 0, batchSize: 5 }),
      ]);
    });
    expect(results.map((result) => result.status)).toEqual(["done", "done"]);
    expect((await east.report({ runId: "b" })).unchanged).toBe(4);
  });

  // Run "a" writes and holds its savepoint open until run "b" has either written and released
  // (the interleaving under test) or queued behind it; then "a" reports "unchanged", rolling its
  // savepoint back. Run "b" writes and reports "changed". Each order once failed differently:
  // "b" rolling back with "a" and the batch aborting, or "b" settling `changed` with its write
  // silently undone. Distinct executors share one connection, as a host wrapping it per call.
  test.each([
    { order: "a rolls back while b's savepoint is open", bWaitsInMutate: true },
    { order: "b releases into a's savepoint before a rolls back", bWaitsInMutate: false },
  ])(
    "batches on distinct executors over one connection never interleave: $order",
    async ({ bWaitsInMutate }) => {
      const bProgressed = Promise.withResolvers<void>();
      let aFinished: Promise<unknown> = Promise.resolve();
      const log: string[] = [];
      const mark: BulkAction = {
        key: "mark",
        version: "1",
        authorize: async () => true,
        async mutate({ tx, runId }) {
          log.push(`${runId} writes`);
          await tx.query("INSERT INTO marks (run_id) VALUES ($1)", [runId]);
          if (runId === "a") {
            await bProgressed.promise;
            log.push("a rolls back");
            return "unchanged";
          }
          if (bWaitsInMutate) {
            bProgressed.resolve();
            await aFinished;
          }
          return "changed";
        },
      };
      const marks = await createTestBulkOperations({ resolveAction: () => mark });
      try {
        await marks.executor.query("CREATE TABLE marks (run_id text)", []);
        const east = marks.service.forTenant("east");
        const one = sql`SELECT 'r1'::text AS record_id, NULL::text AS expected_version`;
        for (const runId of ["a", "b"]) {
          await east.snapshot({ ...run(runId, one), action: "mark" });
        }
        const results = await marks.executor.transaction(async (tx) => {
          // Host wrappers, one object per call, that copy the connection's session identity.
          const a = east
            .inTransaction({
              query: (text, params) => tx.query(text, params),
              [sqlSession]: tx[sqlSession],
            })
            .batch({ runId: "a", expectedDone: 0, batchSize: 1 });
          aFinished = a.catch(() => undefined);
          let bQueried = false;
          const b = east
            .inTransaction({
              [sqlSession]: tx[sqlSession],
              async query(text, params) {
                bQueried = true;
                // Order 2: "b" settles only after "a" has rolled back.
                if (text.includes("SET outcome = result.outcome")) await aFinished;
                const result = await tx.query(text, params);
                if (text.startsWith("RELEASE SAVEPOINT")) bProgressed.resolve();
                return result as never;
              },
            })
            .batch({ runId: "b", expectedDone: 0, batchSize: 1 });
          // Unqueued, "b" sends its first query within microtasks of the call. If it has sent
          // none by the next macrotask, it is queued behind "a": release "a".
          setImmediate(() => {
            if (!bQueried) bProgressed.resolve();
          });
          return Promise.all([a, b]);
        });

        expect(results.map((result) => result.status)).toEqual(["done", "done"]);
        // "b" started only after "a" settled.
        expect(log).toEqual(["a writes", "a rolls back", "b writes"]);
        const { rows } = await marks.executor.query<{ run_id: string }>(
          "SELECT run_id FROM marks",
          [],
        );
        expect(rows).toEqual([{ run_id: "b" }]);
        expect(await east.report({ runId: "a" })).toMatchObject({ unchanged: 1, changed: 0 });
        expect(await east.report({ runId: "b" })).toMatchObject({ unchanged: 0, changed: 1 });
      } finally {
        await marks.close();
      }
    },
  );

  test("a batch queued while another batch's item statement fails runs after its rollback", async () => {
    // Run "a"'s insert fails and its action refuses the item. Run "b" starts while that failing
    // statement is in flight. Reading the session with SQL put a query behind it, before "a"'s
    // ROLLBACK TO, and "b" failed with 25P02 (current transaction is aborted).
    let startB: () => Promise<unknown> = async () => undefined;
    let b: Promise<unknown> | undefined;
    const duplicate: BulkAction<"duplicate"> = {
      key: "dup",
      version: "1",
      authorize: async () => true,
      async mutate({ tx, refuse }) {
        try {
          await tx.query("INSERT INTO uniq (id) VALUES (1)", []);
        } catch {
          refuse("duplicate");
        }
        return "changed";
      },
    };
    const dup = await createTestBulkOperations<"duplicate">({ resolveAction: () => duplicate });
    try {
      await dup.executor.query(
        "CREATE TABLE uniq (id int PRIMARY KEY); INSERT INTO uniq VALUES (1)",
        [],
      );
      const east = dup.service.forTenant("east");
      const one = sql`SELECT 'r1'::text AS record_id, NULL::text AS expected_version`;
      for (const runId of ["a", "b"]) {
        await east.snapshot({ ...run(runId, one), action: "dup" });
      }
      const outcome = await dup.executor.transaction(async (tx) => {
        const aExec: SqlExecutor = {
          [sqlSession]: tx[sqlSession],
          query(text, params) {
            const pending = tx.query(text, params);
            if (text.startsWith("INSERT INTO uniq")) b = startB();
            return pending as never;
          },
        };
        const bExec: SqlExecutor = {
          [sqlSession]: tx[sqlSession],
          query: (text, params) => tx.query(text, params),
        };
        startB = () =>
          east.inTransaction(bExec).batch({ runId: "b", expectedDone: 0, batchSize: 1 });
        const a = await east
          .inTransaction(aExec)
          .batch({ runId: "a", expectedDone: 0, batchSize: 1 });
        return { a, b: await b };
      });
      const refused = [{ recordId: "r1", outcome: "refused", code: "duplicate" }];
      expect(outcome).toEqual({
        a: { status: "done", done: 1, items: refused },
        b: { status: "done", done: 1, items: refused },
      });
      expect(await east.report({ runId: "b" })).toMatchObject({ refused: 1 });
    } finally {
      await dup.close();
    }
  });

  test("a batch started from inside an action on the same transaction throws NESTED_BATCH", async () => {
    let nested: unknown = "not started";
    let east: BulkOperationsClient | undefined;
    const outer: BulkAction = {
      key: "outer",
      version: "1",
      authorize: async () => true,
      async mutate({ tx }) {
        const call = east!
          .inTransaction(tx)
          .batch({ runId: "inner", expectedDone: 0, batchSize: 1 });
        call.catch(() => undefined);
        // Queued behind this batch, the call never settles: by the next macrotask it is still
        // pending, so "pending" proves the hang without a timeout.
        nested = await Promise.race([
          call.then(
            () => "settled",
            (error: unknown) => error,
          ),
          new Promise((resolve) => setImmediate(() => resolve("pending"))),
        ]);
        return "unchanged";
      },
    };
    const nesting = await createTestBulkOperations({ resolveAction: () => outer });
    try {
      const client = nesting.service.forTenant("east");
      east = client;
      const one = sql`SELECT 'r1'::text AS record_id, NULL::text AS expected_version`;
      await client.snapshot({ ...run("outer", one), action: "outer" });
      await client.snapshot({ ...run("inner", one), action: "outer" });
      const result = await nesting.executor.transaction((tx) =>
        client.inTransaction(tx).batch({ runId: "outer", expectedDone: 0, batchSize: 1 }),
      );
      expect(result).toMatchObject({ status: "done", done: 1 });
      expect(isBulkOperationsError(nested, "NESTED_BATCH")).toBe(true);
      expect(await client.report({ runId: "inner" })).toMatchObject({ done: 0, status: "running" });
    } finally {
      await nesting.close();
    }
  });

  test("a failed batch releases the nesting guard and leaves the host transaction usable", async () => {
    let captured: SqlExecutor | undefined;
    let fail = true;
    const outer: BulkAction = {
      key: "outer",
      version: "1",
      async authorize({ tx }) {
        captured = tx;
        if (fail) throw new Error("permission service unavailable");
        return true;
      },
      mutate: async () => "unchanged",
    };
    const later = await createTestBulkOperations({ resolveAction: () => outer });
    try {
      const east = later.service.forTenant("east");
      const one = sql`SELECT 'r1'::text AS record_id, NULL::text AS expected_version`;
      await east.snapshot({ ...run("a", one), action: "outer" });
      await east.snapshot({ ...run("b", one), action: "outer" });
      const result = await later.executor.transaction(async (tx) => {
        await expect(
          east.inTransaction(tx).batch({ runId: "a", expectedDone: 0, batchSize: 1 }),
        ).rejects.toThrow("permission service unavailable");
        fail = false;
        const next = { runId: "b", expectedDone: 0, batchSize: 1 };
        // The nesting guard is gone, but the action's savepoint has already closed.
        await expect(east.inTransaction(captured!).batch(next)).rejects.toMatchObject({
          code: "TRANSACTION_CLOSED",
        });
        return east.inTransaction(tx).batch(next);
      });
      expect(result).toMatchObject({ status: "done", done: 1 });
    } finally {
      await later.close();
    }
  });

  test("a retired action revision stops the run with action_unavailable", async () => {
    const east = bulk.service.forTenant("east");
    await east.snapshot({ ...run("old", selectAll("east")), version: "0" });
    expect(await east.batch({ runId: "old", expectedDone: 0, batchSize: 5 })).toEqual({
      status: "failed",
      done: 0,
      code: "action_unavailable",
    });
    expect(await east.report({ runId: "old" })).toMatchObject({
      status: "stopped",
      code: "action_unavailable",
      remaining: 5,
    });
  });
});

test("refuse only accepts the declared refusal codes", () => {
  const action: BulkAction<Refusal> = {
    key: "k",
    version: "1",
    authorize: async () => true,
    async mutate({ refuse }) {
      // @ts-expect-error "unknown_code" is not a declared refusal.
      refuse("unknown_code");
      return "changed";
    },
  };
  expectTypeOf(action.key).toBeString();
});
