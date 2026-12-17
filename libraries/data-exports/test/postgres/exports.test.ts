import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import { fakeClock } from "@makerkit/stack-kit/testing";
import postgres from "postgres";
import { ident, migrate } from "@makerkit/stack-kit/sql";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createDataExports, isDataExportsError } from "../../src/index.ts";
import type { DataExportsOptions, DataExportsStore, ExportAuthorization } from "../../src/index.ts";
import { migrations, postgresDataExportsStore } from "../../src/postgres.ts";
import { databaseUrl, describeWithDatabase, uniqueSchema } from "./environment.ts";

const code = (expected: Parameters<typeof isDataExportsError>[1]) => (error: unknown) =>
  isDataExportsError(error, expected);

describeWithDatabase("PostgreSQL store", () => {
  const schema = uniqueSchema();
  let pool: pg.Pool;
  let store: DataExportsStore;
  let run: string;
  let part: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl });
    await migrate({ executor: fromPg(pool), migrations, schema });
    store = postgresDataExportsStore(fromPg(pool), { schema });
    run = ident(schema, "run").text;
    part = ident(schema, "part").text;
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool?.end();
  });

  test("racing advances commit one part, downloads reauthorize, and expiry sweeps only tenant data", async () => {
    let allowed = true;
    let readers = 0;
    const bothReading = Promise.withResolvers<void>();
    const hostOptions: DataExportsOptions = {
      store,
      async authorize(access: ExportAuthorization) {
        return allowed && access.actor === "operator" && access.tenantId === "tenant";
      },
      async readPage({ after }) {
        if (after) return { rows: [["line\nbreak", 2n]], next: null };
        // Deterministic barrier: both workers have read the run before either appends.
        if (++readers === 2) bothReading.resolve();
        await bothReading.promise;
        return { rows: [['=SUM("x")', 9007199254740993n]], next: "first" };
      },
    };
    const request = {
      id: "import-exports",
      actorId: "operator",
      snapshot: "snapshot-v1",
      columns: ["Customer", "ID"],
      expiresAt: new Date(Date.now() + 60_000),
    };
    const access = { id: request.id, actorId: request.actorId };
    const exports = createDataExports(hostOptions).forTenant("tenant");

    // A request in a rolled-back host transaction leaves nothing behind.
    await expect(
      fromPg(pool).transaction(async (tx) => {
        await exports.inTransaction(tx).request({ ...request, id: "rollback" });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await expect(exports.status({ ...access, id: "rollback" })).rejects.toSatisfy(
      code("NOT_FOUND"),
    );

    expect(await exports.request(request)).toEqual({ status: "created" });
    const old = await store.get({ tenantId: "tenant", id: request.id }, new Date());
    expect(old).not.toBeNull();
    // Expiry round-trips whatever the session's DateStyle.
    const expires = await fromPg(pool).transaction(async (tx) => {
      await tx.query("SET LOCAL DateStyle = 'SQL, DMY'", []);
      return (await store.inTransaction(tx).get({ tenantId: "tenant", id: request.id }, new Date()))
        ?.expiresAt;
    });
    expect(expires?.getTime()).toBe(request.expiresAt.getTime());

    expect(await exports.request(request)).toEqual({ status: "duplicate" });
    await expect(exports.request({ ...request, snapshot: "snapshot-v2" })).rejects.toSatisfy(
      code("KEY_CONFLICT"),
    );
    await expect(exports.download(access)).rejects.toSatisfy(code("NOT_READY"));
    const raced = await Promise.all([
      exports.advance({ id: request.id }),
      exports.advance({ id: request.id }),
    ]);
    expect(raced.map((result) => result.status).sort()).toEqual(["lease_lost", "more"]);
    expect(await exports.advance({ id: request.id })).toEqual({ status: "done" });
    expect((await exports.status(access)).rows).toBe(2);

    const pending = await exports.download(access);
    await pending.next();
    allowed = false;
    await expect(pending.next()).rejects.toSatisfy(code("NOT_FOUND"));
    allowed = true;
    const otherTenant = createDataExports(hostOptions).forTenant("other");
    await expect(otherTenant.download(access)).rejects.toSatisfy(code("NOT_FOUND"));

    const csv = await new Response(await exports.downloadStream(access)).text();
    expect(csv).toBe(
      '"Customer","ID"\r\n"\'=SUM(""x"")","9007199254740993"\r\n"line\nbreak","2"\r\n',
    );

    const next = await exports.download(access);
    expect(await exports.cancel(access)).toEqual({ status: "cancelled" });
    await expect(next.next()).rejects.toSatisfy(code("NOT_FOUND"));

    await pool.query(`UPDATE ${run} SET expires_at=now()`);
    expect(await otherTenant.purgeExpired()).toEqual({ runs: 0, parts: 0 });
    expect(await exports.purgeExpired()).toEqual({ runs: 1, parts: 3 });
    expect((await pool.query(`SELECT * FROM ${part}`)).rows).toEqual([]);

    // A purged ID can be reused; the generation fences the old run's writers and readers.
    const replacement = { ...request, snapshot: "replacement" };
    expect(await exports.request(replacement)).toEqual({ status: "created" });
    const fence = { ...old!, nextPart: 1 };
    expect(await store.append(fence, { count: 1, next: null, text: "old" }, new Date())).toEqual({
      status: "stale",
    });
    const newRun = await store.get({ tenantId: "tenant", id: request.id }, new Date());
    expect(newRun?.generation).not.toBe(old?.generation);
    expect(newRun?.rows).toBe(0);
    expect(
      await store.append(newRun!, { count: 1, next: null, text: "replacement" }, new Date()),
    ).toEqual({ status: "appended" });
    expect(await store.part(old!, 1, new Date())).toBeNull();
    expect(await store.part(newRun!, 1, new Date())).toBe("replacement");

    // A cancel authorized against a run that is purged and replaced meanwhile does nothing.
    const enteredAuthorization = Promise.withResolvers<string | undefined>();
    const finishAuthorization = Promise.withResolvers<void>();
    const cancelClient = createDataExports({
      ...hostOptions,
      async authorize(input) {
        if (input.operation === "cancel" && input.generation) {
          enteredAuthorization.resolve(input.generation);
          await finishAuthorization.promise;
        }
        return hostOptions.authorize(input);
      },
    }).forTenant("tenant");
    const staleCancel = cancelClient.cancel(access).catch((error: unknown) => error);
    try {
      expect(await enteredAuthorization.promise).toBe(newRun?.generation);
      await pool.query(`UPDATE ${run} SET expires_at=now()`);
      expect((await exports.purgeExpired()).runs).toBe(1);
      expect(await exports.request(replacement)).toEqual({ status: "created" });
    } finally {
      finishAuthorization.resolve();
    }
    expect(isDataExportsError(await staleCancel, "NOT_FOUND")).toBe(true);
    expect((await exports.status(access)).status).toBe("queued");

    // A status authorized against a run that is cancelled meanwhile reports NOT_FOUND.
    const reading = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const statusClient = createDataExports({
      ...hostOptions,
      async authorize(input) {
        if (input.operation === "read" && input.generation) {
          reading.resolve();
          await cancelled.promise;
        }
        return hostOptions.authorize(input);
      },
    }).forTenant("tenant");
    const staleStatus = statusClient.status(access).catch((error: unknown) => error);
    await reading.promise;
    try {
      expect(await exports.cancel(access)).toEqual({ status: "cancelled" });
    } finally {
      cancelled.resolve();
    }
    expect(isDataExportsError(await staleStatus, "NOT_FOUND")).toBe(true);

    // A large expired run is trimmed across sweeps before it is removed.
    await pool.query(`UPDATE ${run} SET expires_at=now()`);
    await pool.query(
      `INSERT INTO ${part} SELECT $1, $2, part, 'test' FROM generate_series(1, 5) AS part`,
      ["tenant", request.id],
    );
    const sweep = { runLimit: 1, partLimit: 2 };
    expect(await exports.purgeExpired(sweep)).toEqual({ runs: 0, parts: 2 });
    expect((await pool.query(`SELECT * FROM ${part}`)).rowCount).toBe(4);
    expect(await exports.purgeExpired(sweep)).toEqual({ runs: 0, parts: 2 });
    expect(await exports.purgeExpired(sweep)).toEqual({ runs: 1, parts: 2 });
    expect((await pool.query(`SELECT * FROM ${part}`)).rowCount).toBe(0);
  });

  test("pg and postgres.js replay each other's exports and previously encoded columns", async () => {
    const driverSchema = uniqueSchema();
    const driverRun = ident(driverSchema, "run").text;
    const native = postgres(databaseUrl!, { max: 1 });
    try {
      await migrate({ executor: fromPg(pool), migrations, schema: driverSchema });
      const alternate = postgresDataExportsStore(fromPostgresJs(native), { schema: driverSchema });
      const client = (source: DataExportsStore) =>
        createDataExports({
          store: source,
          authorize: async () => true,
          readPage: async () => ({ rows: [], next: null }),
        }).forTenant("drivers");
      const first = client(postgresDataExportsStore(fromPg(pool), { schema: driverSchema }));
      const second = client(alternate);
      expect(() => first.inTransaction(fromPg(pool))).toThrowError(
        expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
      );
      const executor = fromPg(pool);
      const root = { query: executor.query.bind(executor) };
      expect(() => postgresDataExportsStore(root).inTransaction(root)).toThrowError(
        expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
      );
      const request = {
        id: "one",
        actorId: "owner",
        snapshot: "s",
        columns: ["A", "B"],
        expiresAt: new Date(Date.now() + 60_000),
      };
      await expect(first.inTransaction(root).request(request)).rejects.toSatisfy(
        code("TRANSACTION_REQUIRED"),
      );
      await expect(
        executor.transaction(async (tx) => {
          const joined = first.inTransaction({ query: tx.query.bind(tx) });
          expect(await joined.request(request)).toEqual({ status: "created" });
          throw new Error("host rollback");
        }),
      ).rejects.toThrow("host rollback");
      expect(await first.request(request)).toEqual({ status: "created" });
      expect(await second.request(request)).toEqual({ status: "duplicate" });
      const other = { ...request, id: "two" };
      expect(await second.request(other)).toEqual({ status: "created" });
      expect(await first.request(other)).toEqual({ status: "duplicate" });
      const { rows } = await pool.query<{ kind: string }>(
        `SELECT jsonb_typeof(columns) AS kind FROM ${driverRun} WHERE tenant_id='drivers'`,
      );
      expect(rows.map((row) => row.kind)).toEqual(["array", "array"]);
      await pool.query(
        `UPDATE ${driverRun} SET columns=to_jsonb(columns::text) WHERE tenant_id='drivers'`,
      );
      for (const reader of [first, second]) {
        expect(await reader.request(request)).toEqual({ status: "duplicate" });
        expect((await reader.status(request)).columns).toEqual(request.columns);
        await expect(reader.request({ ...request, columns: ["B", "A"] })).rejects.toSatisfy(
          code("KEY_CONFLICT"),
        );
      }
    } finally {
      await native.end();
      await pool.query(`DROP SCHEMA IF EXISTS "${driverSchema}" CASCADE`);
    }
  });

  test("a single-connection worker reads its uncommitted snapshot and writes the CSV", async () => {
    const single = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    try {
      const db = fromPg(single);
      const worker = createDataExports({
        store: postgresDataExportsStore(db, { schema }),
        authorize: async () => true,
        async readPage({ tx }) {
          if (!tx) throw new Error("Missing snapshot transaction");
          const { rows } = await tx.query<{ label: string }>("SELECT label FROM frozen", []);
          return { rows: rows.map(({ label }) => [label]), next: null };
        },
      }).forTenant("snapshot");
      const access = { id: "one", actorId: "owner" };
      await db.transaction(async (tx) => {
        await tx.query(
          "CREATE TEMP TABLE frozen(label text) ON COMMIT DROP; INSERT INTO frozen VALUES ('new')",
          [],
        );
        const bound = worker.inTransaction(tx);
        await bound.request({
          ...access,
          snapshot: "s",
          columns: ["Name"],
          expiresAt: new Date(Date.now() + 60_000),
        });
        expect(await bound.advance(access)).toEqual({ status: "done" });
      });
      expect(await new Response(await worker.downloadStream(access)).text()).toBe(
        '"Name"\r\n"new"\r\n',
      );
    } finally {
      await single.end();
    }
  });

  test("text parsers preserve request conflicts and numeric checkpoint and sweep results", async () => {
    const textSchema = uniqueSchema();
    const textPool = new pg.Pool({
      connectionString: databaseUrl,
      types: {
        getTypeParser(oid, format) {
          return oid === 16 || oid === 23 ? String : pg.types.getTypeParser(oid, format);
        },
      },
    });
    try {
      const clock = fakeClock();
      await migrate({ executor: fromPg(pool), migrations, schema: textSchema });
      const source = postgresDataExportsStore(fromPg(textPool), { schema: textSchema });
      const client = createDataExports({
        store: source,
        clock,
        authorize: async () => true,
        readPage: async () => {
          throw new Error("source offline");
        },
      }).forTenant("text");
      const input = {
        id: "one",
        actorId: "owner",
        columns: ["A"],
        snapshot: "s",
        expiresAt: "2026-01-02",
      };
      await client.request(input);
      expect(await client.request(input)).toEqual({ status: "duplicate" });
      await expect(client.request({ ...input, snapshot: "other" })).rejects.toSatisfy(
        code("KEY_CONFLICT"),
      );
      expect(await client.advance(input)).toEqual({
        status: "retry",
        delayMs: 30_000,
        code: "READ_FAILED",
      });
      expect(await source.get({ tenantId: "text", id: input.id }, clock.now())).toMatchObject({
        nextPart: 1,
        attempts: 1,
      });
      clock.advance(86_400_000);
      expect(await client.purgeExpired()).toEqual({ runs: 1, parts: 1 });
    } finally {
      await textPool.end();
      await pool.query(`DROP SCHEMA IF EXISTS "${textSchema}" CASCADE`);
    }
  });

  test("the service-wide purge sweeps expired runs of every tenant", async () => {
    const service = createDataExports({
      store,
      authorize: async () => true,
      readPage: async () => ({ rows: [], next: null }),
    });
    const request = {
      id: "sweep",
      actorId: "operator",
      snapshot: "s",
      columns: ["A"],
      expiresAt: new Date(Date.now() + 60_000),
    };
    for (const tenant of ["sweep-a", "sweep-b"]) await service.forTenant(tenant).request(request);
    await pool.query(`UPDATE ${run} SET expires_at=now() WHERE id='sweep'`);
    expect(await service.purgeExpired()).toEqual({ runs: 2, parts: 2 });
  });
});
