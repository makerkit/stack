import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createSharedInbox } from "../../src/index.ts";
import { postgresSharedInboxStore } from "../../src/postgres.ts";
import { databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";
import { conversationsOn, migrateBoth, waitUntilBlocked } from "./support.ts";

describeWithDatabase("the conversation → ticket lock order", () => {
  const janitor = new SchemaJanitor();
  const pools: pg.Pool[] = [];
  let observer: TransactionalSqlExecutor;

  function session(applicationName: string): TransactionalSqlExecutor {
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      application_name: applicationName,
      max: 1,
    });
    pools.push(pool);
    return fromPg(pool);
  }

  beforeAll(() => {
    observer = session("inbox_lock_observer");
  });
  afterAll(async () => {
    await janitor.drop(observer);
    await Promise.all(pools.map((pool) => pool.end()));
  });

  /** Two independent sessions over the same schemas, each with its own services. */
  async function setup(label: string) {
    const schemas = { conversations: janitor.name("Conv_Lock"), inbox: janitor.name("Inbox_Lock") };
    await migrateBoth(observer, schemas);
    const services = (executor: TransactionalSqlExecutor) => {
      const conversations = conversationsOn(executor, schemas.conversations, () => "staff");
      const inbox = createSharedInbox({
        conversations,
        store: postgresSharedInboxStore(executor, { schema: schemas.inbox }),
        authorize: () => true,
        enqueueReply: async () => {},
      });
      return { conversations: conversations.forTenant("t"), inbox: inbox.forTenant("t") };
    };
    const holderName = `${schemas.inbox}_${label}_holder`;
    const waiterName = `${schemas.inbox}_${label}_waiter`;
    const holderExecutor = session(holderName);
    const holder = services(holderExecutor);
    const waiter = services(session(waiterName));
    const actor = { conversationId: "c1", actorId: "agent" };
    await holder.inbox.open(actor, { type: "case", id: "1" });
    return { schemas, holderExecutor, holder, waiter, waiterName, actor };
  }

  function track<T>(promise: Promise<T>) {
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    promise.then(markSettled, markSettled);
    return { promise, settled: () => settled };
  }

  test("locking the ticket before the conversation deadlocks with an inbox command (control)", async () => {
    const { schemas, holderExecutor, holder, waiter, waiterName, actor } = await setup("raw");
    const blocked = Promise.withResolvers<void>();
    // Barrier: the competing command starts only once the holder owns its lock.
    const held = Promise.withResolvers<void>();

    const outer = holderExecutor.transaction(async (tx) => {
      // The foot-gun the helper removes: host code that locks the ticket first.
      await tx.query(
        `SELECT 1 FROM "${schemas.inbox}".ticket WHERE tenant_id=$1 AND conversation_id=$2 FOR UPDATE`,
        ["t", actor.conversationId],
      );
      held.resolve();
      await blocked.promise;
      await holder.conversations.inTransaction(tx).append({
        ...actor,
        key: "direct",
        visibility: "staff",
        body: "Direct note.",
      });
    });
    // Racing the holder surfaces its failure instead of waiting on a barrier it never reaches.
    await Promise.race([held.promise, outer]);
    // The command takes the conversation lock, then waits for the ticket.
    const command = track(
      waiter.inbox.execute({
        ...actor,
        type: "note",
        key: "note",
        expectedRevision: 0,
        body: "Note.",
      }),
    );
    await waitUntilBlocked(observer, waiterName, command.settled);
    blocked.resolve();

    const outcomes = await Promise.allSettled([outer, command.promise]);
    const deadlocks = outcomes.filter(
      (outcome) =>
        outcome.status === "rejected" && (outcome.reason as { code?: string }).code === "40P01",
    );
    expect(deadlocks).toHaveLength(1);
  });

  test("lockForWrite serializes a composed transaction with inbox commands without deadlock", async () => {
    const { holderExecutor, holder, waiter, waiterName, actor } = await setup("helper");
    const blocked = Promise.withResolvers<void>();
    // Barrier: the competing command starts only once the holder owns both locks. Without it
    // the command can win the conversation lock first and the holder sees a moved revision.
    const held = Promise.withResolvers<void>();

    const outer = holderExecutor.transaction(async (tx) => {
      const locked = await holder.inbox.inTransaction(tx).lockForWrite(actor.conversationId);
      expect(locked).toMatchObject({
        status: "locked",
        conversationRevision: 0,
        ticket: { revision: 0 },
      });
      held.resolve();
      await blocked.promise;
      // With both locks held, direct Conversations writes and inbox commands compose freely.
      await holder.conversations.inTransaction(tx).append({
        ...actor,
        key: "direct",
        visibility: "staff",
        body: "Technician arrived.",
      });
      return holder.inbox.inTransaction(tx).execute({
        ...actor,
        type: "note",
        key: "composed",
        expectedRevision: 0,
        body: "Set an inspection.",
      });
    });
    // Racing the holder surfaces its failure instead of waiting on a barrier it never reaches.
    await Promise.race([held.promise, outer]);
    // The concurrent command waits on the conversation lock, before it could hold the ticket.
    const command = track(
      waiter.inbox.execute({
        ...actor,
        type: "note",
        key: "competing",
        expectedRevision: 0,
        body: "Same ticket.",
      }),
    );
    await waitUntilBlocked(observer, waiterName, command.settled);
    blocked.resolve();

    const [composed, competing] = await Promise.all([outer, command.promise]);
    expect(composed.status).toBe("applied");
    expect(competing).toEqual({ status: "stale" });
    expect((await holder.inbox.get(actor))?.revision).toBe(1);
  });
});
