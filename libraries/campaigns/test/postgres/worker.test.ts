import { afterAll, afterEach, beforeAll, describe, expect, test } from "vite-plus/test";
import { campaignMessaging, type CampaignMessagingOptions } from "@makerkit/campaigns/messaging";
import { migrations } from "@makerkit/campaigns/postgres";
import { MessageNotSentError, type MessageSender } from "@makerkit/messaging";
import { migrations as messaging } from "@makerkit/messaging/postgres";
import { migrate, type SqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fakeClock } from "@makerkit/stack-kit/testing";
import pg from "pg";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
if (!connectionString && process.env.CI) throw new Error("STACK_TEST_DATABASE_URL is required");
const clock = fakeClock();
const initial = clock.now();
const review = {
  subjectId: "launch",
  sendAt: initial,
  expiresAt: new Date(+initial + 86400000),
  recipients: [{ recipientId: "device" }],
  content: { channel: "push", topic: "new", payload: { version: 2 } },
};
const accepted: MessageSender = async (d) => ({ reference: { mailbox: "push", providerId: d.id } });

async function waitForBlock(holder: SqlExecutor, pid: number) {
  const deadline = AbortSignal.timeout(10000);
  for (;;) {
    deadline.throwIfAborted();
    const { rows } = await holder.query<{ blocked: boolean }>(
      "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
      [pid],
    );
    if (rows[0]?.blocked) return;
  }
}

describe.skipIf(!connectionString)("campaign handoff on independent PostgreSQL connections", () => {
  const schema = "campaigns_" + crypto.randomUUID().replaceAll("-", "");
  const messagingSchema = schema + "_messaging";
  const first = new pg.Client({ connectionString }),
    second = new pg.Client({ connectionString });
  const a = fromPg(first),
    b = fromPg(second);
  const options: CampaignMessagingOptions = {
    schema,
    messagingSchema,
    clock,
    capacity: { providerId: "mail", maxConcurrent: 1, maxMessages: 1, windowMs: 60_000 },
    check: async () => ({ action: "send" }),
  };
  const left = campaignMessaging(a, options),
    right = campaignMessaging(b, options);
  const north = left.forTenant("north"),
    south = right.forTenant("south");
  let pid: number;
  beforeAll(async () => {
    await Promise.all([first.connect(), second.connect()]);
    await migrate({ executor: a, migrations, schema });
    await migrate({ executor: a, migrations: messaging, schema: messagingSchema });
    pid = (await second.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  });
  afterEach(async () => {
    clock.set(initial);
    await first.query(
      `TRUNCATE "${schema}".campaign,"${schema}".admission,"${schema}".provider,"${schema}".recovery,"${messagingSchema}".message CASCADE`,
    );
  });
  afterAll(async () => {
    try {
      await first.query(`DROP SCHEMA IF EXISTS "${schema}","${messagingSchema}" CASCADE`);
    } finally {
      await Promise.all([first.end(), second.end()]);
    }
  });

  test("a second connection recovers only the committed review for its own tenant", async () => {
    const first = await north.review(review);
    const key = { subjectId: review.subjectId };
    const peer = right.forTenant("north");
    const next = await a.transaction(async (tx) => {
      const replacement = await north
        .inTransaction(tx)
        .review({ ...review, replaces: first.revision });
      expect(await peer.current(key)).toEqual(first);
      return replacement;
    });
    expect(await peer.current(key)).toEqual(next);
    expect(await south.current(key)).toBeNull();
  });

  test("locked opt-out wins over a competing claim before any provider access", async () => {
    const row = await north.confirm(await north.review(review));
    await first.query(
      `CREATE TABLE "${schema}".consent(active boolean);INSERT INTO "${schema}".consent VALUES (true)`,
    );
    const gated = campaignMessaging(b, {
      ...options,
      check: async (tx) => {
        const result = await tx.query<{ active: boolean }>(
          `SELECT active FROM "${schema}".consent FOR SHARE`,
          [],
        );
        return result.rows[0]?.active ? { action: "send" } : { action: "skip", reason: "OPT_OUT" };
      },
    });
    const { step } = await a.transaction(async (tx) => {
      await tx.query(`UPDATE "${schema}".consent SET active=false`, []);
      const step = gated.deliverNext(accepted);
      await waitForBlock(tx, pid);
      return { step };
    });
    expect(await step).toMatchObject({ status: "skipped" });
    expect((await north.recipients(row)).items).toMatchObject([{ status: "skipped", attempts: 0 }]);
  });

  test("an admission after a lock wait spends a complete rolling minute across tenants", async () => {
    await north.confirm(await north.review(review));
    const row = await south.confirm(await south.review(review));
    const { step } = await a.transaction(async (tx) => {
      await tx.query(`INSERT INTO "${schema}".provider(id) VALUES ('mail')`, []);
      const step = right.deliverNext(accepted);
      await waitForBlock(tx, pid);
      clock.advance(10000);
      return { step };
    });
    expect(await step).toMatchObject({ status: "done", tenantId: "north" });
    clock.advance(50000);
    expect(await left.deliverNext(accepted)).toMatchObject({
      status: "deferred",
      tenantId: "south",
    });
    expect((await south.recipients(row)).items).toMatchObject([
      { retryAt: new Date(+initial + 70000), attempts: 0 },
    ]);
    clock.advance(10000);
    expect(await right.deliverNext(accepted)).toMatchObject({ status: "done", tenantId: "south" });
  });

  test("an in-flight call owns the only slot, and cancellation fences its late retry", async () => {
    const row = await north.confirm(await north.review(review));
    await south.confirm(await south.review(review));
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const pending = left.deliverNext(async () => {
      started.resolve();
      await release.promise;
      throw new MessageNotSentError();
    });
    await started.promise;
    try {
      clock.advance(61000);
      expect(await right.deliverNext(accepted)).toMatchObject({
        status: "deferred",
        tenantId: "south",
      });
      expect(await right.forTenant("north").cancel(row)).toMatchObject({
        status: "cancelled",
        settledAt: null,
      });
    } finally {
      release.resolve();
    }
    expect(await pending).toMatchObject({ status: "cancelled" });
    expect(await north.get(row)).toMatchObject({ status: "cancelled", processed: 1, cancelled: 1 });
    clock.advance(61000);
    expect(await right.deliverNext(accepted)).toMatchObject({ status: "done", tenantId: "south" });
    expect(await left.deliverNext(accepted)).toEqual({ status: "idle" });
  });

  test("two workers sharing a reviewed recipient never create two messages", async () => {
    const row = await north.confirm(await north.review(review));
    const steps = await Promise.all([left.deliverNext(accepted), right.deliverNext(accepted)]);
    expect(steps.map((step) => step.status).sort()).toEqual(["done", "idle"]);
    expect(await north.get(row)).toMatchObject({ status: "complete", accepted: 1 });
    const { rows } = await first.query(
      `SELECT count(*)::int AS n FROM "${messagingSchema}".message`,
    );
    expect(rows).toEqual([{ n: 1 }]);
  });
});
