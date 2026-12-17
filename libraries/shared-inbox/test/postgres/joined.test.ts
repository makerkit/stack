import { sqlSession } from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { createSharedInbox } from "../../src/index.ts";
import type { SharedInboxOptions } from "../../src/index.ts";
import { postgresSharedInboxStore } from "../../src/postgres.ts";
import { databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";
import { conversationsOn, migrateBoth } from "./support.ts";

describeWithDatabase("inbox transaction boundaries", () => {
  const janitor = new SchemaJanitor();
  const schemas = { conversations: janitor.name("threads"), inbox: janitor.name("queue") };
  const resource = { type: "case", id: "one" };
  const actor = { actorId: "agent", conversationId: "ticket" };
  const reply = {
    ...actor,
    key: "reply",
    type: "reply",
    expectedRevision: 0,
    conversationRevision: 0,
    body: "Answer",
  } as const;
  const assign = {
    ...actor,
    key: "assign",
    type: "assign",
    expectedRevision: 0,
    assigneeId: "one",
  } as const;
  let pool: pg.Pool;
  let root: TransactionalSqlExecutor;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl });
    root = fromPg(pool);
    await migrateBoth(root, schemas);
    await root.query(
      `CREATE TABLE "${schemas.inbox}".outbox (tenant_id text, message_id text, PRIMARY KEY (tenant_id,message_id))`,
      [],
    );
  });
  afterAll(async () => {
    await janitor.drop(root);
    await pool.end();
  });

  async function setup(tenant: string, options: Partial<SharedInboxOptions> = {}, executor = root) {
    const conversations = conversationsOn(executor, schemas.conversations, () => "staff");
    const service = createSharedInbox({
      store: postgresSharedInboxStore(executor, { schema: schemas.inbox }),
      conversations,
      authorize: () => true,
      async enqueueReply({ tx, tenantId, messageId }) {
        await tx.query(`INSERT INTO "${schemas.inbox}".outbox VALUES ($1,$2)`, [
          tenantId,
          messageId,
        ]);
      },
      ...options,
    });
    const inbox = service.forTenant(tenant);
    await inbox.open(actor, resource);
    return { inbox, threads: conversations.forTenant(tenant) };
  }

  test("a caught review refusal rolls back the reply, delivery and job but keeps host writes", async () => {
    let refused = true;
    const { inbox, threads } = await setup("review", {
      approvals: {
        async request() {},
        async decide() {
          if (refused) throw new Error("review refused");
        },
      },
    });
    await inbox.execute({ ...reply, actorId: "writer", type: "propose", key: "draft" });
    const approval = {
      ...actor,
      type: "approve",
      key: "approve",
      draftId: "draft",
      expectedRevision: 1,
    } as const;
    await root.transaction(async (tx) => {
      await tx.query(`INSERT INTO "${schemas.inbox}".outbox VALUES ('review','host')`, []);
      await expect(inbox.inTransaction(tx).execute(approval)).rejects.toThrow("review refused");
    });
    expect((await threads.page(actor))?.items).toEqual([]);
    expect(
      (
        await root.query(
          `SELECT message_id FROM "${schemas.inbox}".outbox WHERE tenant_id='review'`,
          [],
        )
      ).rows,
    ).toEqual([{ message_id: "host" }]);
    expect(
      (await root.query(`SELECT * FROM "${schemas.inbox}".delivery WHERE tenant_id='review'`, []))
        .rows,
    ).toEqual([]);
    expect(await inbox.draft(actor, "draft")).toMatchObject({ status: "pending" });
    expect(await inbox.get(actor)).toMatchObject({ revision: 1 });
    refused = false;
    expect(await inbox.execute(approval)).toMatchObject({ status: "applied", revision: 2 });
  });

  test("a callback can use Conversations through a child savepoint but cannot reenter the inbox", async () => {
    // A separately bundled integration can bring its own copy of Shared Inbox.
    vi.resetModules();
    const other = await import("../../src/index.ts");
    const second = other
      .createSharedInbox({
        store: postgresSharedInboxStore(root, { schema: schemas.inbox }),
        conversations: conversationsOn(root, schemas.conversations, () => "staff"),
        authorize: () => true,
        async enqueueReply() {},
      })
      .forTenant("nested");
    const { inbox, threads } = await setup("nested", {
      async enqueueReply({ tx }) {
        await tx.savepoint!(async (child) => {
          const wrapped = { ...child };
          await expect(inbox.inTransaction(wrapped).execute(assign)).rejects.toMatchObject({
            code: "NESTED_COMMAND",
          });
          await expect(second.inTransaction(wrapped).execute(assign)).rejects.toMatchObject({
            code: "NESTED_COMMAND",
          });
          await threads.inTransaction(wrapped).append({
            ...actor,
            key: "audit",
            body: "Reply queued",
            visibility: "staff",
          });
        });
      },
    });
    const result = await root.transaction((tx) => inbox.inTransaction(tx).execute(reply));
    expect(result).toMatchObject({ status: "applied", revision: 1 });
    expect((await threads.page(actor))?.items.map((item) => item.body)).toEqual([
      "Answer",
      "Reply queued",
    ]);
  });

  test("a host failure with SQLSTATE 25P01 retains its cause after rollback", async () => {
    const failure = Object.assign(new Error("job store refused the write"), { code: "25P01" });
    const { inbox, threads } = await setup("hook_error", {
      async enqueueReply() {
        throw failure;
      },
    });
    await root.transaction(async (tx) => {
      await expect(inbox.inTransaction(tx).execute(reply)).rejects.toBe(failure);
    });
    expect((await threads.page(actor))?.items).toEqual([]);
  });

  test("a failed enqueue cannot strand a message or swallow a sibling write on the session", async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { inbox, threads } = await setup("enqueue", {
      async enqueueReply() {
        entered.resolve();
        await resume.promise;
        throw new Error("enqueue failed");
      },
    });
    await root.transaction(async (tx) => {
      const first = expect(inbox.inTransaction(tx).execute(reply)).rejects.toThrow(
        "enqueue failed",
      );
      await entered.promise;
      const wrapped = { query: tx.query.bind(tx), [sqlSession]: tx[sqlSession] };
      const other = inbox.inTransaction(wrapped).execute(assign);
      resume.resolve();
      await first;
      expect(await other).toMatchObject({ status: "applied", revision: 1 });
    });
    expect((await threads.page(actor))?.items).toEqual([]);
    expect(await inbox.get(actor)).toMatchObject({ revision: 1, assigneeId: "one" });
  });

  test("joined reads and wrapped writes wait for a failing SQL savepoint to roll back", async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const creator = conversationsOn(root, schemas.conversations, async ({ tx }) => {
      await tx.query("SELECT 1", []);
      return "staff" as const;
    }).forTenant("sql_failure");
    const { inbox, threads } = await setup("sql_failure", {
      async authorize({ operation, tx }) {
        if (operation === "read") {
          await tx.query("SELECT 1", []);
        }
        return true;
      },
      async enqueueReply({ tx }) {
        try {
          await tx.query("SELECT 1/0", []);
        } catch (error) {
          entered.resolve();
          await finish.promise;
          throw error;
        }
      },
    });
    await root.transaction(async (tx) => {
      const failed = expect(inbox.inTransaction(tx).execute(reply)).rejects.toMatchObject({
        code: "22012",
      });
      await entered.promise;
      const read = threads.inTransaction(tx).publicContext(actor);
      const ticket = inbox.inTransaction(tx).get(actor);
      const create = creator
        .inTransaction(tx)
        .create({ ...actor, conversationId: "next" }, resource);
      const wrapped = { query: tx.query.bind(tx), [sqlSession]: tx[sqlSession] };
      const sibling = inbox.inTransaction(wrapped).execute(assign);
      finish.resolve();
      const [, context, result, current, created] = await Promise.all([
        failed,
        read,
        sibling,
        ticket,
        create,
      ]);
      expect(created.status).toBe("created");
      expect(current?.conversationId).toBe(actor.conversationId);
      expect(context).toMatchObject({ revision: 0, items: [] });
      expect(result.status).toBe("applied");
    });
    expect((await inbox.get(actor))?.assigneeId).toBe("one");
  });

  test("overlapping assignments share one revision check across wrappers", async () => {
    const { inbox } = await setup("assign");
    const results = await root.transaction(async (tx) => {
      const wrapped = { query: tx.query.bind(tx), [sqlSession]: tx[sqlSession] };
      return Promise.all([
        inbox.inTransaction(tx).execute(assign),
        inbox.inTransaction(wrapped).execute({ ...assign, key: "other", assigneeId: "two" }),
      ]);
    });
    expect(results.map((result) => result.status).sort()).toEqual(["applied", "stale"]);
    expect(await inbox.get(actor)).toMatchObject({ revision: 1 });
  });

  test("a simultaneous approval and rejection cannot both decide one draft", async () => {
    const { inbox, threads } = await setup("race");
    await inbox.execute({ ...reply, actorId: "writer", type: "propose", key: "draft" });
    const command = { ...actor, draftId: "draft", expectedRevision: 1 };
    const outcomes = await root.transaction(async (tx) => {
      const joined = inbox.inTransaction(tx);
      return Promise.all([
        joined.execute({ ...command, type: "approve", key: "yes" }),
        joined.execute({ ...command, type: "reject", key: "no" }),
      ]);
    });
    expect(outcomes.map((result) => result.status).sort()).toEqual(["applied", "stale"]);
    expect((await inbox.get(actor))?.revision).toBe(2);
    const accepted = outcomes[0].status === "applied";
    expect((await inbox.draft(actor, "draft"))?.status).toBe(accepted ? "approved" : "rejected");
    expect((await threads.page(actor))?.items).toHaveLength(accepted ? 1 : 0);
  });

  test("one provider event cannot land on two tickets in a joined transaction", async () => {
    const { inbox, threads } = await setup("route");
    const second = { ...actor, conversationId: "other" };
    await inbox.open(second, resource);
    const receive = {
      type: "receive",
      key: "receive",
      source: { mailbox: "box", eventId: "one" },
      body: "help",
    } as const;
    const results = await root.transaction((tx) =>
      Promise.all(
        [actor, second].map((target) => inbox.inTransaction(tx).execute({ ...receive, ...target })),
      ),
    );
    expect(results.map((result) => result.status).sort()).toEqual(["applied", "route_conflict"]);
    const pages = await Promise.all([threads.page(actor), threads.page(second)]);
    expect(pages.flatMap((page) => page?.items ?? [])).toHaveLength(1);
  });

  test("text pg parsers still give boolean flags and numeric delivery revisions", async () => {
    const textPool = new pg.Pool({
      connectionString: databaseUrl,
      types: {
        getTypeParser(oid, format) {
          return oid === 16 || oid === 23 ? String : pg.types.getTypeParser(oid, format);
        },
      },
    });
    try {
      const { inbox } = await setup("text", {}, fromPg(textPool));
      expect(await inbox.get(actor)).toMatchObject({
        pendingReview: false,
        automationPaused: false,
      });
      const sent = await inbox.execute(reply);
      if (!("messageId" in sent) || !sent.messageId) throw new Error("Missing reply");
      const delivery = await inbox.delivery(actor, sent.messageId);
      expect(delivery?.revision).toBe(0);
      const report = { messageId: sent.messageId, expectedRevision: 0, status: "sent" } as const;
      expect(await inbox.reportDelivery(actor, report)).toEqual({ status: "recorded" });
      expect(await inbox.reportDelivery(actor, report)).toEqual({ status: "duplicate" });
    } finally {
      await textPool.end();
    }
  });

  test("autocommit roots cannot join and all commands require READ COMMITTED", async () => {
    const { inbox } = await setup("isolation");
    const refusal = { code: "TRANSACTION_REQUIRED" };
    expect(() => inbox.inTransaction(root)).toThrowError(expect.objectContaining(refusal));
    const wrapped = inbox.inTransaction({ query: root.query.bind(root) });
    await expect(wrapped.open(actor, resource)).rejects.toMatchObject(refusal);
    await root.transaction(async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", []);
      const client = inbox.inTransaction(tx);
      const unsupported = { code: "UNSUPPORTED_ISOLATION" };
      await expect(client.open(actor, resource)).rejects.toMatchObject(unsupported);
      await expect(client.execute(assign)).rejects.toMatchObject(unsupported);
      await expect(
        client.reportDelivery(actor, { messageId: "m", status: "sent", expectedRevision: 0 }),
      ).rejects.toMatchObject(unsupported);
    });
  });
});
