import { readFileSync } from "node:fs";
import { migrate } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createConversations } from "../../src/index.ts";
import {
  messageMetadataMigrations,
  migrations,
  postgresConversationsStore,
} from "../../src/postgres.ts";
import { describeSchema, upgradeSql } from "../fixtures/catalog.ts";
import { databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";

describeWithDatabase("Conversations on PostgreSQL", () => {
  const janitor = new SchemaJanitor();
  let pool: pg.Pool;
  let executor: TransactionalSqlExecutor;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    executor = fromPg(pool);
  });
  afterAll(async () => {
    await janitor.drop(executor);
    await pool.end();
  });

  const actor = { conversationId: "case", actorId: "agent" };
  const resource = { type: "case", id: "one" };
  const message = { ...actor, key: "post", body: "First", visibility: "shared" } as const;

  test.each(["different", "same", "conflicting", "unguarded"] as const)(
    "overlapping appends in one transaction resolve %s keys without losing the transaction",
    async (mode) => {
      const schema = janitor.name("joined");
      await migrate({ executor, migrations, schema });
      const both = Promise.withResolvers<void>();
      let reads = 0;
      const threads = createConversations({
        store: postgresConversationsStore(executor, { schema }),
        async authorize({ operation }) {
          if (operation === "append") {
            if (++reads === 2) both.resolve();
            await both.promise;
          }
          return "staff" as const;
        },
      }).forTenant("t");
      await threads.create(actor, resource);
      const a = mode === "unguarded" ? message : { ...message, expectedRevision: 0 };
      const b = {
        ...a,
        key: mode === "different" || mode === "unguarded" ? "another" : a.key,
        body: mode === "same" ? a.body : "Second",
      };
      const results = await executor.transaction((tx) =>
        Promise.all([threads.inTransaction(tx).append(a), threads.inTransaction(tx).append(b)]),
      );
      const other = {
        same: "duplicate",
        conflicting: "key_conflict",
        different: "stale",
        unguarded: "appended",
      };
      expect(results.map((result) => result.status).sort()).toEqual(["appended", other[mode]]);
      const count = mode === "unguarded" ? 2 : 1;
      expect(await threads.revision(actor)).toBe(count);
      expect((await threads.page(actor))?.items).toHaveLength(count);
    },
  );

  test.each(["merge", "revoke"] as const)(
    "a waiting metadata writer observes the previous transaction's %s",
    async (mode) => {
      const schema = janitor.name("metadata");
      await migrate({ executor, migrations, schema });
      await migrate({ executor, migrations: messageMetadataMigrations, schema });
      await executor.query(`CREATE TABLE "${schema}".revoked (actor_id text PRIMARY KEY)`, []);
      const thread = createConversations({
        store: postgresConversationsStore(executor, { schema, messageMetadata: true }),
        async authorize({ actor, operation, tx }) {
          if (operation !== "patch_metadata") return "staff";
          const { rows } = await tx.query(`SELECT 1 FROM "${schema}".revoked WHERE actor_id=$1`, [
            actor.actorId,
          ]);
          return rows.length ? "denied" : "staff";
        },
      }).forTenant("t");
      await thread.create(actor, resource);
      const appended = await thread.append(message);
      if (appended.status !== "appended") throw new Error("Setup failed");
      const id = appended.messageId;
      const result = await executor.transaction(async (second) => {
        const { rows } = await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid", []);
        const writer = await executor.transaction(async (first) => {
          await thread
            .inTransaction(first)
            .patchMessageMetadata(actor, id, { kind: "voice", state: "pending" });
          if (mode === "revoke") {
            await first.query(`INSERT INTO "${schema}".revoked VALUES ($1)`, [actor.actorId]);
          }
          const pending = thread
            .inTransaction(second)
            .patchMessageMetadata(actor, id, {
              transcript: "Hello",
              state: "done",
            })
            .catch((error: unknown) => error);

          // Commit only once PostgreSQL confirms the second session is waiting on the first.
          const timeout = AbortSignal.timeout(10_000);
          while (true) {
            timeout.throwIfAborted();
            const { rows: locks } = await first.query<{ blocked: boolean }>(
              "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
              [rows[0]!.pid],
            );
            if (locks[0]?.blocked) return { pending };
          }
        });
        return writer.pending;
      });
      const stored = (await thread.message(actor, id))?.metadata;
      if (mode === "merge") {
        expect(result).toBeUndefined();
        expect(stored).toEqual({ kind: "voice", transcript: "Hello", state: "done" });
      } else {
        expect(result).toMatchObject({ code: "NOT_FOUND" });
        expect(stored).toEqual({ kind: "voice", state: "pending" });
      }
      expect(await thread.revision(actor)).toBe(1);
    },
  );

  test("context stops at the revision captured before another joined append", async () => {
    const schema = janitor.name("context");
    await migrate({ executor, migrations, schema });
    const captured = Promise.withResolvers<void>();
    const appended = Promise.withResolvers<void>();
    const threads = createConversations({
      store: postgresConversationsStore(executor, { schema }),
      async authorize({ operation }) {
        if (operation === "context") {
          captured.resolve();
          await appended.promise;
        }
        return "staff" as const;
      },
    }).forTenant("t");
    await threads.create(actor, resource);
    await threads.append(message);
    const page = await executor.transaction(async (tx) => {
      const joined = threads.inTransaction(tx);
      const pending = joined.publicContext(actor, { limit: 1 });
      await captured.promise;
      try {
        await joined.append({ ...message, key: "later", body: "Later" });
      } finally {
        appended.resolve();
      }
      return pending;
    });
    expect(page).toMatchObject({ revision: 1, items: [{ body: "First" }], nextCursor: null });
    expect(await threads.revision(actor)).toBe(2);
  });

  test("text boolean parsers preserve resource and message conflicts", async () => {
    const schema = janitor.name("text");
    await migrate({ executor, migrations, schema });
    const textPool = new pg.Pool({
      connectionString: databaseUrl,
      types: {
        getTypeParser(oid, format) {
          return oid === 16 ? String : pg.types.getTypeParser(oid, format);
        },
      },
    });
    try {
      const threads = createConversations({
        store: postgresConversationsStore(fromPg(textPool), { schema }),
        authorize: () => "staff",
      }).forTenant("t");
      await threads.create(actor, resource);
      expect((await threads.create(actor, { ...resource, id: "two" })).status).toBe("key_conflict");
      const original = await threads.append(message);
      expect(await threads.append(message)).toEqual({ ...original, status: "duplicate" });
      expect(await threads.append({ ...message, body: "Different" })).toEqual({
        status: "key_conflict",
      });
    } finally {
      await textPool.end();
    }
  });

  test("autocommit cannot create a thread or claim to hold a write lock", async () => {
    const schema = janitor.name("binding");
    await migrate({ executor, migrations, schema });
    const threads = createConversations({
      store: postgresConversationsStore(executor, { schema }),
      authorize: () => "staff",
    }).forTenant("t");
    const refusal = { code: "TRANSACTION_REQUIRED" };
    expect(() => threads.inTransaction(executor)).toThrowError(expect.objectContaining(refusal));
    const wrapped = threads.inTransaction({ query: executor.query.bind(executor) });
    await expect(wrapped.create(actor, resource)).rejects.toMatchObject(refusal);
    await expect(wrapped.lockForWrite(actor.conversationId)).rejects.toMatchObject(refusal);
    expect(await threads.resource(actor)).toBeNull();
  });

  test("append waits for a revocation serialized by the conversation lock", async () => {
    const schema = janitor.name("Conversations_Lock");
    await migrate({ executor, migrations, schema });
    await executor.query(
      `CREATE TABLE "${schema}".append_access (allowed boolean NOT NULL);
       INSERT INTO "${schema}".append_access VALUES (true);`,
      [],
    );

    // Signals when the append starts its conversation row lock.
    const attempted = Promise.withResolvers<void>();
    let observeLock = false;
    const observed: TransactionalSqlExecutor = {
      query: (text, params) => executor.query(text, params),
      transaction: (work) =>
        executor.transaction((tx) =>
          work({
            query<R>(text: string, params: readonly unknown[]) {
              if (observeLock && text.includes("FOR UPDATE")) attempted.resolve();
              return tx.query<R>(text, params);
            },
          }),
        ),
    };
    const conversations = createConversations({
      store: postgresConversationsStore(observed, { schema }),
      async authorize({ operation, tx }) {
        if (operation !== "append") return "staff";
        const { rows } = await tx.query<{ allowed: boolean }>(
          `SELECT allowed FROM "${schema}".append_access`,
          [],
        );
        return rows[0]?.allowed ? "staff" : "denied";
      },
    }).forTenant("workspace");
    const actor = { conversationId: "thread", actorId: "member" };
    expect(await conversations.create(actor, { type: "case", id: "1" })).toEqual({
      status: "created",
      id: "thread",
    });

    const ready = Promise.withResolvers<void>();
    const revoke = executor.transaction(async (tx: SqlExecutor) => {
      await conversations.inTransaction(tx).lockForWrite(actor.conversationId);
      await tx.query(`UPDATE "${schema}".append_access SET allowed=false`, []);
      observeLock = true;
      ready.resolve();
      await attempted.promise;
    });
    await ready.promise;
    const append = conversations.append({
      ...actor,
      body: "Pending message",
      visibility: "shared",
      key: "post",
    });
    const [, result] = await Promise.allSettled([revoke, append]);
    expect(result).toMatchObject({
      status: "rejected",
      reason: { name: "ConversationsError", code: "NOT_FOUND" },
    });
    expect(await conversations.page(actor)).toEqual({ items: [], nextCursor: null });
  });

  test("the documented preview upgrade yields a fresh install's schema and keeps the data", async () => {
    const legacy = janitor.name("conversations_preview");
    const upgraded = janitor.name("Conversations_Upgraded");
    const fresh = janitor.name("conversations_fresh");
    const previewSchema = readFileSync(
      new URL("../fixtures/preview-schema.sql", import.meta.url),
      "utf8",
    );
    await executor.transaction(async (tx) => {
      await tx.query(
        `CREATE SCHEMA "${legacy}"; SET LOCAL search_path TO "${legacy}";\n${previewSchema}
        INSERT INTO makerkit_conversation VALUES ('t','c','case','1',1);
        INSERT INTO makerkit_conversation_message
          (tenant_id,conversation_id,id,ordinal,request_key,author_id,body,visibility)
          VALUES ('t','c','m1',1,'k1','customer','Hello','shared');`,
        [],
      );
    });

    const upgrade = upgradeSql
      .replaceAll("public.", `"${legacy}".`)
      // The schema as a string value, then as an identifier.
      .replaceAll("'conversations'", `'${upgraded}'`)
      .replaceAll(/\bconversations\b/g, `"${upgraded}"`);
    await executor.transaction((tx) => tx.query(upgrade, []));
    // Idempotent: a second run finds nothing left to move.
    await executor.transaction((tx) => tx.query(upgrade, []));

    const baselined = await migrate({ executor, migrations, schema: upgraded, baseline: 1 });
    expect(baselined.baselined.map((entry) => entry.version)).toEqual([1]);
    await migrate({ executor, migrations, schema: fresh });
    const expected = await describeSchema(executor, fresh);
    expect(expected.length).toBeGreaterThan(20);
    expect(await describeSchema(executor, upgraded)).toEqual(expected);
    const { rows } = await executor.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_class WHERE relnamespace = quote_ident($1)::regnamespace`,
      [legacy],
    );
    expect(rows[0]?.count).toBe("0");

    const conversations = createConversations({
      store: postgresConversationsStore(executor, { schema: upgraded }),
      authorize: () => "staff",
    }).forTenant("t");
    const actor = { conversationId: "c", actorId: "agent" };
    expect(
      await conversations.append({ ...actor, key: "k2", body: "Hi there", visibility: "shared" }),
    ).toMatchObject({ status: "appended" });
    const page = await conversations.page(actor);
    expect(page?.items.map((message) => message.body)).toEqual(["Hello", "Hi there"]);
    expect(page?.items[0]?.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });
});
