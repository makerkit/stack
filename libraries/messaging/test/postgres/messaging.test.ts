import { migrate } from "@makerkit/stack-kit/sql";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fakeClock } from "@makerkit/stack-kit/testing";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vite-plus/test";
import { ChannelUnavailableError, createMessaging, MessageNotSentError } from "../../src/index.ts";
import { migrations, postgresMessagingStore } from "../../src/postgres.ts";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
if (!connectionString) {
  if (process.env.CI) throw new Error("STACK_TEST_DATABASE_URL must be set in CI.");
  console.warn("Set STACK_TEST_DATABASE_URL to run the Messaging PostgreSQL tests.");
}

const input = {
  recipientId: "patient",
  key: "reminder/42",
  topic: "reminder",
  subject: "appointment/42",
  channel: "sms",
  payload: { visit: "42" },
};
const filter = { subject: input.subject };
const accepted = async () => ({ reference: { mailbox: "support", providerId: "1" } });

async function waitForBlock(holder: SqlExecutor, waitingPid: number) {
  const deadline = AbortSignal.timeout(10_000);
  for (;;) {
    deadline.throwIfAborted();
    const { rows } = await holder.query<{ blocked: boolean }>(
      "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
      [waitingPid],
    );
    if (rows[0]?.blocked) return;
  }
}

describe.skipIf(!connectionString)("Messaging on independent PostgreSQL sessions", () => {
  const schema = `messaging_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = new pg.Client({ connectionString });
  const second = new pg.Client({ connectionString });
  const left = fromPg(first);
  const right = fromPg(second);
  const clock = fakeClock();
  const firstStore = postgresMessagingStore(left, { schema });
  const secondStore = postgresMessagingStore(right, { schema });
  const a = createMessaging({ store: firstStore, clock });
  const b = createMessaging({ store: secondStore, clock });
  const north = a.forTenant("north");
  const peer = b.forTenant("north");
  let connected = false;
  let waitingPid: number;

  beforeAll(async () => {
    await Promise.all([first.connect(), second.connect()]);
    connected = true;
    await migrate({ executor: left, migrations, schema });
    const result = await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    waitingPid = result.rows[0]!.pid;
  });
  afterEach(async () => {
    await first.query(`DELETE FROM "${schema}".message`);
  });
  afterAll(async () => {
    try {
      if (connected) await first.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await Promise.all([first.end(), second.end()]);
    }
  });

  test.each(["duplicate", "conflict"])(
    "publisher waiting on a key observes a %s after commit",
    async (kind) => {
      const { pending, original } = await left.transaction(async (tx) => {
        const original = await north.inTransaction(tx).publish(input);
        const request = kind === "duplicate" ? input : { ...input, channel: "other" };
        const pending = peer.publish(request).catch((error: unknown) => error);
        await waitForBlock(tx, waitingPid);
        return { pending, original };
      });
      if (kind === "duplicate")
        expect(await pending).toEqual({ id: original.id, status: "duplicate" });
      else expect(await pending).toMatchObject({ code: "CONFLICT" });
      expect((await peer.list(filter)).items).toMatchObject([
        { id: original.id, channel: input.channel },
      ]);
    },
  );

  test("a worker cannot submit a rolled-back publication", async () => {
    await expect(
      left.transaction(async (tx) => {
        await north.inTransaction(tx).publish(input);
        expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
    expect((await peer.list(filter)).items).toEqual([]);
  });

  test("the first worker's committed claim excludes another worker and cancellation until settlement", async () => {
    const { id } = await north.publish(input);
    // The second session runs inside the sender so the first cannot settle early.
    const observed: unknown[] = [];
    const step = await a.deliverNext(async () => {
      observed.push((await peer.list(filter)).items[0]?.status);
      observed.push(await peer.cancel({ id }));
      observed.push(await b.deliverNext(accepted));
      return accepted();
    });
    expect(observed).toEqual(["sending", { cancelled: 0 }, { status: "idle" }]);
    expect(step).toEqual({ status: "done", tenantId: "north", messageId: id });
    expect((await peer.list(filter)).items).toMatchObject([{ status: "sent", attempts: 1 }]);
  });

  test("a pending cancellation excludes a worker and a rollback restores eligibility", async () => {
    const { id } = await north.publish(input);
    await expect(
      left.transaction(async (tx) => {
        expect(await north.inTransaction(tx).cancel(filter)).toEqual({ cancelled: 1 });
        expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await b.deliverNext(accepted)).toEqual({
      status: "done",
      tenantId: "north",
      messageId: id,
    });
  });

  test("a worker skips a cancellation lock and sends the next message", async () => {
    const firstMessage = await north.publish(input);
    clock.advance(1);
    const next = await north.publish({ ...input, key: "next" });
    await left.transaction(async (tx) => {
      await north.inTransaction(tx).cancel({ id: firstMessage.id });
      expect(await b.deliverNext(accepted)).toEqual({
        status: "done",
        tenantId: "north",
        messageId: next.id,
      });
    });
    expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
    expect((await peer.list(filter)).items).toMatchObject([
      { id: next.id, status: "sent" },
      { id: firstMessage.id, status: "cancelled", attempts: 0 },
    ]);
  });

  test("a crash after possible acceptance becomes unknown without another provider call", async () => {
    const { id } = await north.publish(input);
    // Claim commits, then the worker goes away with no acknowledgement.
    const token = crypto.randomUUID();
    const claimed = await firstStore.claim(token, clock.now(), 120_000);
    expect(claimed).toMatchObject({ status: "claimed", delivery: { id } });
    clock.advance(119_999);
    expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
    clock.advance(1);
    const attempts: string[] = [];
    expect(
      await b.deliverNext(async (delivery) => {
        attempts.push(delivery.id);
        return accepted();
      }),
    ).toEqual({ status: "failed", outcome: "unknown", tenantId: "north", messageId: id });
    expect(attempts).toEqual([]);
    expect(await firstStore.settle(token, { state: "sent", ...(await accepted()) }, clock)).toEqual(
      { status: "lease_lost" },
    );
    expect((await peer.list(filter)).items).toMatchObject([
      { status: "unknown", attempts: 1, reference: null },
    ]);
    expect(await a.deliverNext(accepted)).toEqual({ status: "idle" });
  });

  test("a delayed claim response cannot start a send after a peer closes the lease", async () => {
    const { id } = await north.publish(input);
    const committed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const slow = createMessaging({
      clock,
      store: {
        ...firstStore,
        async claim(...args) {
          const result = await firstStore.claim(...args);
          committed.resolve();
          await resume.promise;
          return result;
        },
      },
    });
    const submissions: string[] = [];
    const step = slow.deliverNext(async (delivery) => {
      submissions.push(delivery.id);
      return accepted();
    });
    try {
      await committed.promise;
      clock.advance(120_000);
      expect(await b.deliverNext(accepted)).toEqual({
        status: "failed",
        outcome: "unknown",
        tenantId: "north",
        messageId: id,
      });
    } finally {
      resume.resolve();
    }
    expect(await step).toEqual({ status: "lease_lost", tenantId: "north", messageId: id });
    expect(submissions).toEqual([]);
    expect(await peer.getByReference((await accepted()).reference)).toBeNull();
  });

  test("a failed database settlement after provider acceptance cannot cause a second send", async () => {
    const { id } = await north.publish(input);
    const submissions: string[] = [];
    const send = async () => {
      submissions.push(id);
      return accepted();
    };
    // Fail the durable update after the real worker calls the sender.
    await first.query(
      `ALTER TABLE "${schema}".message ADD CONSTRAINT reject_sent CHECK (status <> 'sent')`,
    );
    try {
      await expect(a.deliverNext(send)).rejects.toMatchObject({ code: "23514" });
    } finally {
      await first.query(`ALTER TABLE "${schema}".message DROP CONSTRAINT reject_sent`);
    }
    expect((await peer.list(filter)).items).toMatchObject([{ status: "sending", attempts: 1 }]);
    expect(await peer.publish(input)).toEqual({ status: "duplicate", id });
    expect(await b.deliverNext(send)).toEqual({ status: "idle" });
    clock.advance(120_000);
    expect(await b.deliverNext(send)).toEqual({
      status: "failed",
      outcome: "unknown",
      tenantId: "north",
      messageId: id,
    });
    expect(await b.deliverNext(send)).toEqual({ status: "idle" });
    expect(submissions).toEqual([id]);
  });

  test("a settlement delayed across lease expiry cannot requeue using a stale timestamp", async () => {
    const { id } = await north.publish(input);
    const token = crypto.randomUUID();
    expect(await secondStore.claim(token, clock.now(), 120_000)).toMatchObject({
      status: "claimed",
    });
    const { pending } = await left.transaction(async (tx) => {
      await tx.query(`SELECT id FROM "${schema}".message WHERE id=$1 FOR UPDATE`, [id]);
      const pending = secondStore
        .settle(
          token,
          {
            state: "pending",
            errorCode: "MESSAGE_NOT_SENT",
            delayMs: 0,
          },
          clock,
        )
        .catch((error: unknown) => error);
      await waitForBlock(tx, waitingPid);
      clock.advance(120_000);
      return { pending };
    });
    expect(await pending).toEqual({ status: "lease_lost" });
    expect(await a.deliverNext(accepted)).toEqual({
      status: "failed",
      outcome: "unknown",
      tenantId: "north",
      messageId: id,
    });
    expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
  });

  test("duplicate provider acceptance keeps the winner's binding on real PostgreSQL", async () => {
    await north.publish(input);
    await north.publish({ ...input, key: "other" });
    const outer = await a.deliverNext(async () => {
      await b.deliverNext(accepted);
      return accepted();
    });
    expect(outer).toMatchObject({ status: "failed", outcome: "unknown" });
    const history = (await peer.list(filter)).items;
    const { reference } = await accepted();
    expect(history.find((item) => item.status === "sent")).toEqual(
      await peer.getByReference(reference),
    );
    expect(history.find((item) => item.status === "unknown")).toMatchObject({
      reference: null,
      lastErrorCode: "REFERENCE_CONFLICT",
    });
    expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
  });

  test("a failed cancellation of in-flight work leaves a later safe retry cancellable", async () => {
    const { id } = await north.publish(input);
    const cancelled: number[] = [];
    const result = await a.deliverNext(async () => {
      cancelled.push((await peer.cancel(filter)).cancelled);
      throw new MessageNotSentError();
    });
    expect(result).toEqual({ status: "retry", tenantId: "north", messageId: id });
    expect(cancelled).toEqual([0]);
    expect(await peer.cancel(filter)).toEqual({ cancelled: 1 });
    clock.advance(30_000);
    expect(await a.deliverNext(accepted)).toEqual({ status: "idle" });
  });

  test("an isolation level unable to see the key winner refuses a joined publication", async () => {
    await left.transaction(async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
      await expect(north.inTransaction(tx).publish(input)).rejects.toMatchObject({
        code: "UNSUPPORTED_ISOLATION",
      });
    });
    expect((await peer.list(filter)).items).toHaveLength(0);
  });

  test("default database clock marks an immediate message due and preserves its original schedule", async () => {
    const service = createMessaging({ store: firstStore });
    const messages = service.forTenant("tenant");
    const { id } = await messages.publish(input);
    const summary = (await messages.list(filter)).items[0];
    expect(await service.deliverNext(accepted)).toEqual({
      status: "done",
      tenantId: "tenant",
      messageId: id,
    });
    expect(await messages.getByReference((await accepted()).reference)).toMatchObject({
      sendAt: summary?.sendAt,
      status: "sent",
    });
  });

  const scope = { recipientId: input.recipientId, subject: input.subject };
  const step = {
    scheduleKey: "before",
    topic: input.topic,
    channel: input.channel,
    payload: input.payload,
  };
  const reminder = { ...scope, ...step, version: 1 };
  const sequence = { ...scope, version: 1, messages: [step, { ...step, scheduleKey: "after" }] };
  const reference = { mailbox: "support", providerId: "1" };

  // Wait for a real database lock before letting the winning writer commit.
  async function contend<T>(
    write: (joined: typeof north) => Promise<unknown>,
    compete: () => Promise<T>,
  ) {
    const { pending } = await left.transaction(async (tx) => {
      await write(north.inTransaction(tx));
      const pending = compete();
      void pending.catch(() => {});
      await waitForBlock(tx, waitingPid);
      return { pending };
    });
    return pending;
  }

  test("reverse-order batches serialize from an empty subject and a stale batch writes nothing", async () => {
    const reverse = { ...sequence, messages: sequence.messages.toReversed() };
    const replay = await contend(
      (c) => c.scheduleMany(sequence),
      () => peer.scheduleMany(reverse),
    );
    expect(replay.status).toBe("duplicate");
    if (replay.status === "stale") throw new Error("unexpected stale result");
    const ids = replay.messages.map((m) => m.id);
    expect((await peer.get({ id: ids[0]! }))?.scheduleKey).toBe("after");
    expect((await peer.list(filter)).items).toHaveLength(2);
    const stale = await contend(
      (c) => c.scheduleMany({ ...reverse, version: 3 }),
      () =>
        peer.scheduleMany({
          ...sequence,
          version: 2,
          messages: [...sequence.messages, { ...step, scheduleKey: "third" }],
        }),
    );
    expect(stale.status).toBe("stale");
    const rows = (await peer.list(filter)).items;
    expect(rows).toHaveLength(4);
    expect(rows.filter((row) => row.status === "pending").map((row) => row.version)).toEqual([
      3, 3,
    ]);
    expect(
      rows
        .filter((row) => row.status === "cancelled")
        .map((row) => row.id)
        .sort(),
    ).toEqual(ids.sort());
  });

  test("a subject cancellation waiting on a replacement sees the newly committed reminder", async () => {
    const { id } = await north.schedule(reminder);
    const result = await contend(
      (c) => c.schedule({ ...reminder, version: 2 }),
      () => peer.cancel(filter),
    );
    expect(result).toEqual({ cancelled: 1 });
    const previous = await peer.get({ id });
    expect(await peer.get({ id: previous!.replacedById! })).toMatchObject({ status: "cancelled" });
    expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
  });

  test("large versions replay exactly regardless of the session's floating point format", async () => {
    await left.transaction(async (tx) => {
      await tx.query("SET LOCAL extra_float_digits = 0", []);
      const client = north.inTransaction(tx);
      const request = { ...reminder, version: Number.MAX_SAFE_INTEGER };
      const { id } = await client.schedule(request);
      expect(await client.schedule(request)).toEqual({ status: "duplicate", id });
      expect((await client.get({ id }))?.version).toBe(request.version);
      expect((await client.list(filter)).items.map((m) => m.version)).toEqual([request.version]);
    });
  });

  test("an ID cancellation followed by scheduling cannot invert the subject lock", async () => {
    const { id } = await north.schedule(reminder);
    const { pending } = await left.transaction(async (tx) => {
      const joined = north.inTransaction(tx);
      await joined.cancel({ id });
      const pending = peer.schedule({ ...reminder, version: 2 });
      void pending.catch(() => {});
      await waitForBlock(tx, waitingPid);
      await joined.schedule({ ...reminder, version: 3 });
      return { pending };
    });
    expect(await pending).toMatchObject({ status: "stale" });
    expect(
      (await north.list(filter)).items.filter((m) => m.status === "pending").map((m) => m.version),
    ).toEqual([3]);
  });

  test("same-version writers cannot bind a key to two payloads", async () => {
    await expect(
      contend(
        (c) => c.schedule(reminder),
        () => peer.schedule({ ...reminder, payload: { different: true } }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await peer.list(filter)).items).toHaveLength(1);
    expect(await peer.schedule(reminder)).toMatchObject({ status: "duplicate" });
  });

  test("a rollback releases the schedule and discards the supersession event", async () => {
    const { id } = await north.schedule(reminder);
    const next = { ...reminder, version: 2 };
    let pending: ReturnType<typeof peer.schedule> | undefined;
    await expect(
      left.transaction(async (tx) => {
        await north.inTransaction(tx).schedule({ ...next, channel: "other" });
        expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
        pending = peer.schedule(next);
        await waitForBlock(tx, waitingPid);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    const replacement = await pending;
    expect(replacement?.status).toBe("replaced");
    expect((await north.history({ id })).items.map((e) => e.type)).toEqual([
      "published",
      "replaced",
    ]);
    expect(await b.deliverNext(accepted)).toEqual({
      status: "done",
      tenantId: "north",
      messageId: replacement?.id,
    });
    expect(await a.deliverNext(accepted)).toEqual({ status: "idle" });
  });

  test("a failed batch restores prior messages and leaves the host transaction usable", async () => {
    const { id } = await north.schedule(reminder);
    await left.transaction(async (tx) => {
      await tx.query(
        `ALTER TABLE "${schema}".message ADD CONSTRAINT refuse_topic CHECK(topic <> 'bad')`,
        [],
      );
      const joined = north.inTransaction(tx);
      await expect(
        joined.scheduleMany({
          ...sequence,
          version: 2,
          messages: [step, { ...step, scheduleKey: "second", topic: "bad" }],
        }),
      ).rejects.toThrow();
      expect((await joined.history({ id })).items).toHaveLength(1);
      expect((await joined.list(filter)).items).toMatchObject([
        { id, status: "pending", replacedById: null },
      ]);
      await tx.query(`ALTER TABLE "${schema}".message DROP CONSTRAINT refuse_topic`, []);
    });
  });

  test.each(["cancel", "replace"] as const)(
    "%s fences an outstanding eligibility check",
    async (action) => {
      const { id } = await north.schedule(reminder);
      const worker = createMessaging({
        store: firstStore,
        clock,
        canSend: async () => {
          expect(await peer.get({ id })).toMatchObject({ status: "checking", attempts: 0 });
          if (action === "cancel") expect(await peer.cancel(filter)).toEqual({ cancelled: 1 });
          else await peer.schedule({ ...reminder, version: 2 });
          return { action: "send" };
        },
      });
      let sent = false;
      expect(
        await worker.deliverNext(async () => {
          sent = true;
          return accepted();
        }),
      ).toEqual({ status: "lease_lost", tenantId: "north", messageId: id });
      expect(sent).toBe(false);
      expect(await peer.get({ id })).toMatchObject({ status: "cancelled", attempts: 0 });
    },
  );

  test("only a fresh eligibility lease can authorize submission", async () => {
    const { id } = await north.schedule(reminder);
    const submissions: string[] = [];
    const fresh = createMessaging({
      store: secondStore,
      clock,
      canSend: () => ({ action: "send" }),
    });
    const slow = createMessaging({
      store: firstStore,
      clock,
      canSend: async () => {
        clock.advance(120_000);
        expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
        expect(
          await fresh.deliverNext(async () => {
            submissions.push("fresh");
            return accepted();
          }),
        ).toEqual({ status: "done", tenantId: "north", messageId: id });
        return { action: "send" };
      },
    });
    expect(
      await slow.deliverNext(async () => {
        submissions.push("late");
        return accepted();
      }),
    ).toEqual({ status: "lease_lost", tenantId: "north", messageId: id });
    expect(submissions).toEqual(["fresh"]);
    expect(await peer.get({ id })).toMatchObject({ status: "sent", attempts: 1 });
  });

  test("send authorization rechecks the deadline after waiting for the row", async () => {
    const { id } = await north.publish({
      ...input,
      expiresAt: new Date(clock.now().getTime() + 1000),
    });
    const token = crypto.randomUUID();
    expect(await secondStore.claim(token, clock.now(), 120_000, true)).toMatchObject({
      status: "checking",
    });
    const { pending } = await left.transaction(async (tx) => {
      await tx.query(`SELECT id FROM "${schema}".message WHERE id=$1 FOR UPDATE`, [id]);
      const pending = secondStore.decide(token, { action: "send" }, clock);
      await waitForBlock(tx, waitingPid);
      clock.advance(1000);
      return { pending };
    });
    expect(await pending).toEqual({ status: "expired" });
    expect(await peer.get({ id })).toMatchObject({ status: "expired", attempts: 0 });
  });

  test.each(["accepted", "retry"])(
    "replacement during submission preserves the %s outcome without reviving an old version",
    async (result) => {
      const { id } = await north.schedule(reminder);
      const outcome = await a.deliverNext(async () => {
        await peer.schedule({ ...reminder, version: 2 });
        if (result === "retry") throw new MessageNotSentError();
        return accepted();
      });
      const next = await peer.schedule({ ...reminder, version: 2 });
      expect(outcome).toEqual({
        status: result === "retry" ? "cancelled" : "done",
        tenantId: "north",
        messageId: id,
      });
      expect(await peer.get({ id })).toMatchObject({
        status: result === "retry" ? "cancelled" : "sent",
        replacedById: next.id,
      });
      if (result === "accepted") {
        expect(await peer.receipt({ reference, status: "read" })).toEqual({ status: "recorded" });
        expect(await peer.get({ id })).toMatchObject({ receipt: { status: "read" } });
      }
      expect(await peer.get({ id: next.id })).toMatchObject({ receipt: null, status: "pending" });
      clock.advance(86_400_000);
      expect(
        await b.deliverNext(async () => ({ reference: { ...reference, providerId: "2" } })),
      ).toEqual({ status: "done", tenantId: "north", messageId: next.id });
      expect(await a.deliverNext(accepted)).toEqual({ status: "idle" });
    },
  );

  test.each(["delivered", "read"] as const)(
    "concurrent %s after read cannot append a second event",
    async (status) => {
      const { id } = await north.publish(input);
      await a.deliverNext(accepted);
      const result = await contend(
        (c) => c.receipt({ reference, status: "read" }),
        () => peer.receipt({ reference, status }),
      );
      expect(result).toEqual({ status: status === "read" ? "duplicate" : "stale" });
      expect((await peer.history({ id })).items.map((e) => e.type)).toEqual([
        "published",
        "sending",
        "sent",
        "receipt",
      ]);
      expect(await north.get({ id })).toMatchObject({
        status: "sent",
        receipt: { status: "read" },
      });
    },
  );

  async function makeUnknown(key: string) {
    const { id } = await north.publish({ ...input, key });
    await a.deliverNext(async () => {
      throw new Error("unknown");
    });
    return id;
  }

  test("competing reconciliation cannot reverse a decision or steal another message's reference", async () => {
    const id = await makeUnknown("first");
    const other = await makeUnknown("second");
    const third = await makeUnknown("third");
    const stale = await contend(
      (c) => c.reconcile({ id, status: "failed" }),
      () => peer.reconcile({ id, status: "sent", reference }),
    );
    expect(stale).toEqual({ status: "stale" });
    await expect(
      contend(
        (c) => c.reconcile({ id: other, status: "sent", reference }),
        () => peer.reconcile({ id: third, status: "sent", reference }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await peer.get({ id: third })).toMatchObject({ status: "unknown", reference: null });
    expect(await peer.getByReference(reference)).toMatchObject({ id: other, status: "sent" });
    expect(await b.deliverNext(accepted)).toEqual({ status: "idle" });
  });

  const frequencyLimit = { maxMessages: 1, windowMs: 60000 };
  test("a second admission waiting at the cap sees the winner's committed send", async () => {
    await north.publish(input);
    await peer.publish({ ...input, key: "other", subject: "another" });
    const one = crypto.randomUUID(),
      two = crypto.randomUUID();
    await firstStore.claim(one, clock.now(), 120000, "frequency");
    const claim = await secondStore.claim(two, clock.now(), 120000, "frequency");
    if (claim.status !== "checking") throw Error("no contender");
    let pending: ReturnType<typeof secondStore.decide> | undefined;
    const paused = postgresMessagingStore(
      {
        ...left,
        transaction: (fn) =>
          left.transaction(async (tx) => {
            const value = await fn(tx);
            pending = secondStore.decide(two, { action: "send" }, clock, frequencyLimit);
            void pending.catch(() => {});
            await waitForBlock(tx, waitingPid);
            return value;
          }),
      },
      { schema },
    );
    expect(await paused.decide(one, { action: "send" }, clock, frequencyLimit)).toMatchObject({
      status: "sending",
    });
    expect(await pending).toEqual({ status: "deferred" });
    expect(await peer.get({ id: claim.delivery.id })).toMatchObject({
      status: "pending",
      attempts: 0,
    });
    await firstStore.settle(one, { state: "sent", reference }, clock);
    const service = createMessaging({ store: secondStore, clock, frequencyLimit });
    clock.advance(59999);
    expect(await service.deliverNext(accepted)).toEqual({ status: "idle" });
    clock.advance(1);
    expect(
      await service.deliverNext(async () => ({ reference: { ...reference, providerId: "2" } })),
    ).toMatchObject({ status: "done", messageId: claim.delivery.id });
  });

  test("a frequency check holds no locks during the actual submission and excludes only that recipient", async () => {
    const limited = createMessaging({ store: firstStore, clock, frequencyLimit });
    const competing = createMessaging({ store: secondStore, clock, frequencyLimit });
    await north.publish(input);
    const result = await limited.deliverNext(async () => {
      await peer.publish({ ...input, key: "blocked" });
      expect(await competing.deliverNext(accepted)).toMatchObject({ status: "deferred" });
      await peer.publish({ ...input, recipientId: "someone_else" });
      expect(
        await competing.deliverNext(async () => ({
          reference: { ...reference, providerId: "other" },
        })),
      ).toMatchObject({ status: "done" });
      throw new Error("unknown");
    });
    expect(result).toMatchObject({ status: "failed", outcome: "unknown" });
  });

  test("replacement fences a fallback decision and prevents a superseded channel from sending", async () => {
    const route = {
      ...scope,
      topic: step.topic,
      payload: {},
      scheduleKey: "reminder",
      version: 1,
      channels: ["chat", "sms"] as const,
    };
    const { id } = await north.schedule(route);
    expect(
      await a.deliverNext(async () => {
        await peer.schedule({ ...route, version: 2 });
        throw new ChannelUnavailableError();
      }),
    ).toMatchObject({ status: "cancelled", messageId: id });
    expect(await peer.get({ id })).toMatchObject({ status: "cancelled", channel: "chat" });
    const sent: string[] = [];
    expect(
      await b.deliverNext(async (d) => {
        sent.push(d.channel);
        return accepted();
      }),
    ).toMatchObject({ status: "done" });
    expect(await a.deliverNext(accepted)).toEqual({ status: "idle" });
    expect(sent).toEqual(["chat"]);
  });

  test("two workers cannot claim the same fallback and a late lease cannot advance it", async () => {
    const { id } = await north.publish({
      ...scope,
      key: "route",
      topic: step.topic,
      payload: {},
      channels: ["chat", "sms", "email"],
    });
    const old = crypto.randomUUID();
    await firstStore.claim(old, clock.now(), 120000);
    expect(
      await firstStore.settle(old, { state: "fallback", errorCode: "CHANNEL_UNAVAILABLE" }, clock),
    ).toEqual({ status: "fallback" });
    const submissions: string[] = [];
    const submit = async (d: { channel: string }) => {
      submissions.push(d.channel);
      return accepted();
    };
    const outcomes = await Promise.all([a.deliverNext(submit), b.deliverNext(submit)]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(["done", "idle"]);
    expect(submissions).toEqual(["sms"]);
    expect(
      await firstStore.settle(old, { state: "fallback", errorCode: "CHANNEL_UNAVAILABLE" }, clock),
    ).toEqual({ status: "lease_lost" });
    expect(await peer.get({ id })).toMatchObject({ status: "sent", channel: "sms", attempts: 2 });
  });

  test("reconciliation of a crashed send fences the expired worker and persists both events", async () => {
    const { id } = await north.publish(input);
    await firstStore.claim("crashed", clock.now(), 120000);
    expect(await peer.reconcile({ id, status: "failed" })).toEqual({ status: "stale" });
    clock.advance(120000);
    expect((await peer.list({ status: "unknown" })).items).toMatchObject([
      { id, status: "unknown" },
    ]);
    const { pending } = await left.transaction(async (tx) => {
      expect(await north.inTransaction(tx).reconcile({ id, status: "failed" })).toEqual({
        status: "recorded",
      });
      const pending = secondStore.settle(
        "crashed",
        { state: "sent", reference: { mailbox: "support", providerId: "late" } },
        clock,
      );
      await waitForBlock(tx, waitingPid);
      return { pending };
    });
    expect(await pending).toMatchObject({ status: "lease_lost" });
    expect((await north.history({ id })).items.map((r) => r.type).slice(-2)).toEqual([
      "unknown",
      "reconciled",
    ]);
    expect((await peer.list({ status: "unknown" })).items).toEqual([]);
  });

  test("v2 upgrade preserves accepted history and counts the original admission across channels", async () => {
    const old = schema + "_v2";
    try {
      await migrate({
        executor: left,
        schema: old,
        migrations: { ...migrations, migrations: migrations.migrations.slice(0, 2) },
      });
      const now = clock.now();
      await first.query(
        `INSERT INTO "${old}".message
        (tenant_id,id,recipient_id,subject,schedule_key,schedule_version,topic,channel,payload,send_at,available_at,changed_at)
        VALUES ('north','legacy',$1,$2,$3,1,$4,$5,$6,$7,$7,$7)`,
        [
          scope.recipientId,
          scope.subject,
          step.scheduleKey,
          step.topic,
          step.channel,
          step.payload,
          now,
        ],
      );
      await first.query(
        `UPDATE "${old}".message SET status='sending',attempts=1,lease='old-lease'`,
      );
      await first.query(
        `UPDATE "${old}".message SET status='sent',lease=NULL,mailbox='support',provider_id='1'`,
      );
      await migrate({ executor: left, schema: old, migrations });
      const service = createMessaging({
        store: postgresMessagingStore(left, { schema: old }),
        clock,
        frequencyLimit,
      });
      const client = service.forTenant("north");
      expect(await client.schedule(reminder)).toEqual({ status: "duplicate", id: "legacy" });
      expect(await client.getByReference(reference)).toMatchObject({
        id: "legacy",
        channel: "sms",
        channels: ["sms"],
      });
      await first.query(`UPDATE "${old}".message SET payload='{}'::jsonb WHERE id='legacy'`);
      expect(
        (await client.history({ id: "legacy" })).items.map((e) => [
          e.type,
          e.channel,
          e.channelAttempt,
        ]),
      ).toEqual([
        ["published", "sms", 0],
        ["sending", "sms", 1],
        ["sent", "sms", 1],
      ]);
      clock.advance(1000);
      await client.publish({ ...input, channel: "chat" });
      expect((await service.deliverNext(accepted)).status).toBe("deferred");
      clock.advance(59000);
      expect(
        (await service.deliverNext(async () => ({ reference: { ...reference, providerId: "2" } })))
          .status,
      ).toBe("done");
    } finally {
      await first.query(`DROP SCHEMA IF EXISTS "${old}" CASCADE`);
    }
  });

  test("v1 migration preserves legacy publish replay, existing receipts and pending work", async () => {
    const legacy = schema + "_v1";
    try {
      await migrate({
        executor: left,
        schema: legacy,
        migrations: { ...migrations, migrations: migrations.migrations.slice(0, 1) },
      });
      await first.query(
        `INSERT INTO "${legacy}".message
        (tenant_id,id,recipient_id,event_key,subject,topic,channel,payload,send_at,available_at,status,attempts,mailbox,provider_id)
        VALUES ('north','old',$1,$2,$3,$4,$5,$6,$7,$7,'pending',0,NULL,NULL),
               ('north','done',$1,'prior',$3,$4,$5,$6,$7,$7,'sent',1,'support','1')`,
        [
          input.recipientId,
          input.key,
          input.subject,
          input.topic,
          input.channel,
          input.payload,
          clock.now(),
        ],
      );
      await migrate({ executor: left, schema: legacy, migrations });
      await migrate({ executor: left, schema: legacy, migrations });
      const service = createMessaging({
        store: postgresMessagingStore(left, { schema: legacy }),
        clock,
      });
      const client = service.forTenant("north");
      expect(await client.publish(input)).toEqual({ status: "duplicate", id: "old" });
      expect(await client.receipt({ reference, status: "delivered" })).toEqual({
        status: "recorded",
      });
      expect((await client.history({ id: "done" })).items.map((e) => e.type)).toEqual([
        "migrated",
        "receipt",
      ]);
      expect(
        await service.deliverNext(async () => ({ reference: { ...reference, providerId: "2" } })),
      ).toEqual({ status: "done", tenantId: "north", messageId: "old" });
      expect((await client.history({ id: "old" })).items.map((e) => e.type)).toEqual([
        "migrated",
        "sending",
        "sent",
      ]);
    } finally {
      await first.query(`DROP SCHEMA IF EXISTS "${legacy}" CASCADE`);
    }
  });
});
