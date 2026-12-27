import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fakeClock } from "@makerkit/stack-kit/testing";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createSharedInbox } from "../../src/index.ts";
import type { SharedInboxClient, SharedInboxOptions } from "../../src/index.ts";
import { postgresSharedInboxStore } from "../../src/postgres.ts";
import { databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";
import { conversationsOn, migrateBoth, waitUntilBlocked } from "./support.ts";

describeWithDatabase("managed inbox delivery races", () => {
  const janitor = new SchemaJanitor();
  const schemas = { conversations: janitor.name("threads"), inbox: janitor.name("queue") };
  const waitingSession = "inbox_worker_" + crypto.randomUUID();
  const jobs = `"${schemas.inbox}".jobs`;
  let pool: pg.Pool;
  let otherPool: pg.Pool;
  let root: TransactionalSqlExecutor;
  let other: TransactionalSqlExecutor;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    otherPool = new pg.Pool({
      connectionString: databaseUrl,
      max: 1,
      application_name: waitingSession,
    });
    root = fromPg(pool);
    other = fromPg(otherPool);
    await migrateBoth(root, schemas);
    await root.query(
      `CREATE TABLE ${jobs} (job_key text PRIMARY KEY, message_id text NOT NULL)`,
      [],
    );
  });
  afterAll(async () => {
    await janitor.drop(root);
    await Promise.all([pool.end(), otherPool.end()]);
  });

  const enqueue: SharedInboxOptions["enqueueReply"] = async ({ tx, jobKey, messageId }) => {
    await tx.query(`INSERT INTO ${jobs} VALUES ($1,$2)`, [jobKey, messageId]);
  };

  function client(executor: TransactionalSqlExecutor, overrides: Partial<SharedInboxOptions> = {}) {
    return createSharedInbox({
      store: postgresSharedInboxStore(executor, { schema: schemas.inbox, managedDeliveries: true }),
      conversations: conversationsOn(executor, schemas.conversations, () => "staff"),
      authorize: () => true,
      enqueueReply: enqueue,
      ...overrides,
    }).forTenant("tenant");
  }

  async function reply(inbox: SharedInboxClient, conversationId: string) {
    const actor = { conversationId, actorId: "worker" };
    await inbox.open(actor, { type: "case", id: conversationId });
    const result = await inbox.execute({
      ...actor,
      type: "reply",
      expectedRevision: 0,
      conversationRevision: 0,
      key: "reply",
      body: "Answer",
    });
    if (result.status !== "applied" || !result.messageId) throw new Error("Expected new reply");
    return { actor, messageId: result.messageId };
  }

  async function claim(inbox: SharedInboxClient, conversationId: string) {
    const job = await reply(inbox, conversationId);
    const lease = await inbox.deliveries.claim(job.actor, job);
    if (lease.status !== "claimed") throw new Error("Expected claim");
    return { ...job, lease };
  }

  // Use a dedicated pool for the second worker. The lock wait, not elapsed time,
  // demonstrates that both operations overlap inside their respective transactions.
  function blocked(operation: Promise<{ status: string }>) {
    let settled = false;
    const result = operation.finally(() => {
      settled = true;
    });
    return { result, waiting: waitUntilBlocked(root, waitingSession, () => settled) };
  }

  test("one claim wins and the waiting worker sees the live lease", async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const first = client(root, {
      async authorize({ operation }) {
        if (operation === "deliver") {
          entered.resolve();
          await resume.promise;
        }
        return true;
      },
    });
    const job = await reply(first, "claim");
    const winner = first.deliveries.claim(job.actor, job);
    await entered.promise;
    const contender = blocked(client(other).deliveries.claim(job.actor, job));
    try {
      await contender.waiting;
    } finally {
      resume.resolve();
    }
    const accepted = await winner;
    expect(accepted.status).toBe("claimed");
    expect(await contender.result).toEqual({ status: "in_flight" });
    expect(await first.deliveries.get(job.actor, job.messageId)).toMatchObject({
      status: "sending",
      revision: 1,
    });
  });

  test("receipts authorize the resolved conversation after waiting for a staff revocation", async () => {
    const inbox = client(root);
    const { actor, messageId, lease } = await claim(inbox, "revoked");
    const reference = { mailbox: "support", providerId: "revoked" };
    await inbox.deliveries.settle(actor, lease, { status: "sent", reference });
    const recipient = client(other, {
      async authorize(request) {
        if (request.operation !== "deliver") return false;
        const { rows } = await request.tx.query(
          `SELECT 1 FROM "${schemas.inbox}".ticket
            WHERE tenant_id=$1 AND conversation_id=$2 AND assignee_id IS NULL`,
          [request.actor.tenantId, request.conversationId],
        );
        return rows.length === 1;
      },
    });
    const { result } = await root.transaction(async (tx) => {
      const assignment = await inbox.inTransaction(tx).execute({
        ...actor,
        type: "assign",
        key: "revoke",
        assigneeId: "another-agent",
        expectedRevision: 1,
      });
      expect(assignment.status).toBe("applied");
      const racing = blocked(recipient.deliveries.receipt(actor, { status: "read", reference }));
      await racing.waiting;
      return racing;
    });
    expect(await result).toEqual({ status: "unmatched" });
    expect(await inbox.deliveries.get(actor, messageId)).toMatchObject({
      receipt: null,
      revision: 2,
    });
  });

  test("a settlement samples lease expiry after the conversation lock", async () => {
    const clock = fakeClock("2026-06-01T09:00:00Z");
    const { actor, messageId, lease } = await claim(
      client(root, { clock, deliveryLeaseMs: 25 }),
      "expiry",
    );
    const inbox = client(other, { clock });
    const { result } = await root.transaction(async (tx) => {
      await client(root).inTransaction(tx).lockForWrite(actor.conversationId);
      const racing = blocked(
        inbox.deliveries.settle(actor, lease, {
          status: "sent",
          reference: { mailbox: "one", providerId: "late" },
        }),
      );
      await racing.waiting;
      clock.advance(25);
      return racing;
    });
    expect(await result).toEqual({ status: "stale" });
    expect(await inbox.deliveries.get(actor, messageId)).toMatchObject({
      status: "unknown",
      revision: 2,
    });
    expect(await inbox.deliveries.claim(actor, { messageId })).toEqual({
      status: "settled",
      outcome: "unknown",
    });
  });

  test("a failed enqueue rolls back both the retry and the outbox insert, even if the caller catches it", async () => {
    const inbox = client(root, {
      async enqueueReply(job) {
        await enqueue(job);
        throw new Error("Queue unavailable");
      },
    });
    const { actor, messageId, lease } = await claim(client(root), "rollback");
    await inbox.deliveries.settle(actor, lease, { status: "failed" });
    await root.transaction(async (tx) => {
      await expect(
        inbox.inTransaction(tx).deliveries.retry(actor, { messageId, expectedRevision: 2 }),
      ).rejects.toThrow("Queue unavailable");
      expect(
        (await tx.query(`SELECT * FROM ${jobs} WHERE message_id=$1`, [messageId])).rows,
      ).toHaveLength(1);
    });
    expect(await inbox.deliveries.get(actor, messageId)).toMatchObject({
      attempt: 1,
      status: "failed",
      revision: 2,
    });
  });

  test("two retries create a single new attempt and a late read cancels the queued successor", async () => {
    for (const race of ["retry", "receipt"]) {
      const inbox = client(root);
      const { actor, messageId, lease } = await claim(inbox, race);
      const reference = { mailbox: "support", providerId: race };
      await inbox.deliveries.settle(actor, lease, { status: "failed", reference });
      const input = { messageId, expectedRevision: 2 };
      const second = client(other).deliveries;
      const { result } = await root.transaction(async (tx) => {
        expect(await inbox.inTransaction(tx).deliveries.retry(actor, input)).toEqual({
          status: "queued",
        });
        const racing = blocked(
          race === "retry"
            ? second.retry(actor, input)
            : second.receipt(actor, { status: "read", reference }),
        );
        await racing.waiting;
        return racing;
      });
      expect(await result).toEqual({ status: race === "retry" ? "duplicate" : "recorded" });
      expect(
        (await root.query(`SELECT * FROM ${jobs} WHERE message_id=$1`, [messageId])).rows,
      ).toHaveLength(2);
      expect(await inbox.deliveries.get(actor, messageId)).toMatchObject({
        status: race === "retry" ? "queued" : "cancelled",
        attempt: 2,
        revision: race === "retry" ? 3 : 4,
        receipt: null,
      });
    }
  });

  test("acceptance waiting behind a retry cancels the new job before it can send", async () => {
    const inbox = client(root);
    const { actor, messageId, lease } = await claim(inbox, "accept-after-retry");
    const reference = { mailbox: "sms", providerId: "accept-after-retry" };
    await inbox.deliveries.settle(actor, lease, { status: "failed", reference });
    const { result } = await root.transaction(async (tx) => {
      expect(
        await inbox.inTransaction(tx).deliveries.retry(actor, { messageId, expectedRevision: 2 }),
      ).toEqual({ status: "queued" });
      const racing = blocked(
        client(other).deliveries.receipt(actor, { reference, status: "sent" }),
      );
      await racing.waiting;
      return racing;
    });
    expect(await result).toEqual({ status: "recorded" });
    expect(await inbox.deliveries.claim(actor, { messageId })).toEqual({
      status: "settled",
      outcome: "cancelled",
    });
  });

  test("a late delivery committed before a waiting claim suppresses the queued resend", async () => {
    const inbox = client(root);
    const { actor, messageId, lease } = await claim(inbox, "late-delivery");
    const reference = { mailbox: "sms", providerId: "late-delivery" };
    await inbox.deliveries.settle(actor, lease, { status: "sent", reference });
    await inbox.deliveries.receipt(actor, {
      status: "failed",
      reference,
      error: { code: "131047" },
    });
    expect(
      (await inbox.deliveries.list(actor, { status: "failed" })).items.some(
        (row) => row.messageId === messageId,
      ),
    ).toBe(true);
    await inbox.deliveries.retry(actor, { messageId, expectedRevision: 3 });
    const { result } = await root.transaction(async (tx) => {
      const api = inbox.inTransaction(tx).deliveries;
      expect(await api.receipt(actor, { status: "delivered", reference })).toEqual({
        status: "recorded",
      });
      const contender = blocked(client(other).deliveries.claim(actor, { messageId }));
      await contender.waiting;
      return contender;
    });
    expect(await result).toEqual({ status: "settled", outcome: "cancelled" });
  });

  test("an earlier read cannot recall a committed claim but fences future retries", async () => {
    const inbox = client(root);
    const { actor, messageId, lease } = await claim(inbox, "claimed-again");
    const reference = { mailbox: "sms", providerId: "claimed-again" };
    await inbox.deliveries.settle(actor, lease, { status: "failed", reference });
    await inbox.deliveries.retry(actor, { messageId, expectedRevision: 2 });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const winner = client(root, {
      async authorize(request) {
        if (request.operation === "deliver" && request.method === "claim") {
          entered.resolve();
          await resume.promise;
        }
        return true;
      },
    }).deliveries.claim(actor, { messageId });
    await entered.promise;
    const contender = blocked(
      client(other).deliveries.receipt(actor, { status: "read", reference }),
    );
    try {
      await contender.waiting;
    } finally {
      resume.resolve();
    }
    const next = await winner;
    if (next.status !== "claimed") throw new Error("Expected claim");
    expect(await contender.result).toEqual({ status: "recorded" });
    expect(await inbox.deliveries.settle(actor, next, { status: "failed" })).toEqual({
      status: "recorded",
    });
    expect(await inbox.deliveries.get(actor, messageId)).toMatchObject({
      status: "failed",
      priorReceiptStatus: "read",
      retryable: false,
    });
    expect(
      (await inbox.deliveries.list(actor, { status: "failed" })).items.find(
        (r) => r.messageId === messageId,
      ),
    ).toMatchObject({ priorReceiptStatus: "read", retryable: false });
    expect(
      await inbox.deliveries.retry(actor, { messageId, expectedRevision: next.revision + 1 }),
    ).toEqual({ status: "stale" });
  });

  test("a retry waiting behind delayed acceptance cannot enqueue another send", async () => {
    const inbox = client(root);
    const { actor, messageId, lease } = await claim(inbox, "accepted-late");
    const reference = { mailbox: "support", providerId: "accepted-late" };
    await inbox.deliveries.settle(actor, lease, { status: "failed", reference });
    await inbox.deliveries.receipt(actor, { status: "failed", reference });
    const { result } = await root.transaction(async (tx) => {
      const accepted = await inbox.inTransaction(tx).deliveries.receipt(actor, {
        status: "sent",
        reference,
      });
      expect(accepted.status).toBe("recorded");
      const racing = blocked(
        client(other).deliveries.retry(actor, { messageId, expectedRevision: 3 }),
      );
      await racing.waiting;
      return racing;
    });
    expect(await result).toEqual({ status: "stale" });
    expect(await inbox.deliveries.get(actor, messageId)).toMatchObject({
      attempt: 1,
      revision: 4,
      status: "sent",
      receipt: { status: "failed", reference },
    });
    expect(
      (await root.query(`SELECT * FROM ${jobs} WHERE message_id=$1`, [messageId])).rows,
    ).toHaveLength(1);
  });

  test("a provider ID contention wait cannot extend a sender's lease", async () => {
    const clock = fakeClock("2026-06-01T11:00:00Z");
    const inbox = client(root, { clock, deliveryLeaseMs: 100 });
    const first = await claim(inbox, "tentative");
    const next = await claim(inbox, "expires-at-provider-lock");
    const second = client(other, { clock }).deliveries;
    const outcome = {
      status: "sent",
      reference: { mailbox: "channel", providerId: "tentative" },
    } as const;
    const rollback = new Error("Discard the provisional binding");
    const result = Promise.withResolvers<{ status: string }>();
    await expect(
      root.transaction(async (tx) => {
        await inbox.inTransaction(tx).deliveries.settle(first.actor, first.lease, outcome);
        const racing = blocked(second.settle(next.actor, next.lease, outcome));
        result.resolve(racing.result);
        await racing.waiting;
        clock.advance(100);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await result.promise).toEqual({ status: "stale" });
    expect(await second.get(next.actor, next.messageId)).toMatchObject({
      status: "unknown",
      reference: null,
    });
    expect(await second.receipt(next.actor, { ...outcome, status: "read" })).toEqual({
      status: "unmatched",
    });
  });

  test("cross-ticket provider ID collisions are atomic and an early webhook can be replayed", async () => {
    const inbox = client(root);
    const first = await claim(inbox, "first");
    const next = await claim(inbox, "next");
    const second = client(other).deliveries;
    const outcome = {
      status: "sent",
      reference: { mailbox: "channel", providerId: "same" },
    } as const;
    const read = { ...outcome, status: "read" } as const;
    const { result } = await root.transaction(async (tx) => {
      await inbox.inTransaction(tx).deliveries.settle(first.actor, first.lease, outcome);
      expect(await second.receipt(first.actor, read)).toEqual({ status: "unmatched" });
      const racing = blocked(second.settle(next.actor, next.lease, outcome));
      await racing.waiting;
      return racing;
    });
    await expect(result).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await second.receipt(first.actor, read)).toEqual({ status: "recorded" });
    expect(await inbox.deliveries.get(first.actor, first.messageId)).toMatchObject({
      status: "sent",
      receipt: read,
    });
    expect(await inbox.deliveries.get(next.actor, next.messageId)).toMatchObject({
      status: "sending",
      reference: null,
      receipt: null,
    });
  });

  test("a recovery scan does not expose a deleted ticket's provider data after authorization", async () => {
    const inbox = client(root);
    const { actor, lease } = await claim(inbox, "old-issue");
    await inbox.deliveries.settle(actor, lease, {
      status: "failed",
      reference: { mailbox: "private", providerId: "old" },
    });
    const reader = client(other, {
      async authorize(request) {
        if (request.operation !== "deliver" || request.conversationId !== actor.conversationId)
          return false;
        await root.query(
          `DELETE FROM "${schemas.inbox}".ticket WHERE tenant_id=$1 AND conversation_id=$2`,
          ["tenant", actor.conversationId],
        );
        return true;
      },
    });
    expect((await reader.deliveries.list(actor, { status: "failed" })).items).toEqual([]);
  });

  test("legacy report authorization observes a concurrent reassignment", async () => {
    const legacy = (executor: TransactionalSqlExecutor) =>
      client(executor, {
        store: postgresSharedInboxStore(executor, { schema: schemas.inbox }),
        async enqueueReply() {},
        async authorize(request) {
          if (request.operation !== "deliver") return true;
          const { rows } = await request.tx.query(
            `SELECT 1 FROM "${schemas.inbox}".ticket WHERE tenant_id=$1 AND conversation_id=$2 AND assignee_id IS NULL`,
            [request.actor.tenantId, request.conversationId],
          );
          return rows.length === 1;
        },
      });
    const inbox = legacy(root);
    const { actor, messageId } = await reply(inbox, "legacy-reassigned");
    const { result } = await root.transaction(async (tx) => {
      const assignment = await inbox.inTransaction(tx).execute({
        ...actor,
        type: "assign",
        key: "reassign",
        assigneeId: "another",
        expectedRevision: 1,
      });
      expect(assignment.status).toBe("applied");
      const racing = blocked(
        legacy(other)
          .reportDelivery(actor, { messageId, expectedRevision: 0, status: "failed" })
          .catch((error: unknown) => ({ status: (error as { code: string }).code })),
      );
      await racing.waiting;
      return racing;
    });
    expect(await result).toEqual({ status: "NOT_FOUND" });
    expect((await inbox.delivery(actor, messageId))?.status).toBe("queued");
  });
});
