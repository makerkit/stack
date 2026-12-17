import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import pg from "pg";
import postgres from "postgres";
import { createNotifications, isNotificationsError } from "@makerkit/notifications";
import { migrations, postgresNotificationsStore } from "@makerkit/notifications/postgres";
import { encodeCursor } from "@makerkit/stack-kit";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import { fakeClock } from "@makerkit/stack-kit/testing/clock";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
const schema = `notifications_${randomUUID().replaceAll("-", "")}`;
const table = `"${schema}".notification`;
const pool = new pg.Pool({ connectionString });
const executor = fromPg(pool);
const store = postgresNotificationsStore(executor, { schema });
const notifications = createNotifications({ store });
const north = notifications.forTenant("north");
const alice = north.forRecipient("alice");
const event = {
  recipientId: "alice",
  key: "invitation-8",
  topic: "invitations",
  title: "You were invited",
  body: "Review your invitation.",
  // The worker claims across tenants, so only the delivery tests opt into email.
  defaults: { inbox: true, email: false },
};
const emailed = { inbox: true, email: true };

before(async () => {
  await migrate({ executor, migrations, schema });
});
after(async () => {
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await pool.end();
  }
});

/**
 * Runs `work` in its own transaction. `blocked()` resolves once PostgreSQL reports that
 * transaction waiting for a lock, and rejects if it finishes without ever waiting.
 */
function contend(work) {
  const pid = Promise.withResolvers();
  let finished = false;
  const result = executor
    .transaction(async (tx) => {
      pid.resolve((await tx.query("SELECT pg_backend_pid() AS pid", [])).rows[0].pid);
      return work(tx);
    })
    .then(
      (value) => ({ value }),
      (error) => ({ error: error.code ?? error.message }),
    )
    .finally(() => {
      finished = true;
      pid.resolve(null);
    });
  async function blocked() {
    const backend = await pid.promise;
    for (;;) {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
        [backend],
      );
      if (rows.length > 0) return;
      if (finished) assert.fail("the contender finished without waiting for a lock");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  return { blocked, result };
}

void test("publishes once under concurrent callers and fences other tenants and recipients", async () => {
  const publications = await Promise.all(Array.from({ length: 12 }, () => north.publish(event)));
  const [first] = publications;
  for (const { id } of publications) assert.equal(id, first.id);
  assert.equal(publications.filter(({ status }) => status === "published").length, 1);
  await assert.rejects(north.publish({ ...event, title: "Different" }), (error) =>
    isNotificationsError(error, "CONFLICT"),
  );
  for (const other of [
    north.forRecipient("bob"),
    notifications.forTenant("south").forRecipient("alice"),
  ]) {
    await assert.rejects(other.markRead(first.id), { code: "NOT_FOUND" });
    await assert.rejects(other.deliveryStatus(first.id), { code: "NOT_FOUND" });
    assert.deepEqual((await other.inbox()).items, []);
    assert.equal(await other.unreadCount(), 0);
  }
  assert.equal(await alice.unreadCount(), 1);
  assert.deepEqual(await alice.markRead(first.id), { status: "read" });
  const revision = async () =>
    (await pool.query(`SELECT xmin::text AS revision FROM ${table} WHERE id = $1`, [first.id]))
      .rows[0].revision;
  const afterRead = await revision();
  assert.deepEqual(await alice.markRead(first.id), { status: "already_read" });
  assert.equal(await revision(), afterRead);
});

void test("paginates rows that share a timestamp", async () => {
  const bob = north.forRecipient("bob");
  for (const key of ["tie-1", "tie-2", "tie-3"]) {
    await north.publish({ ...event, recipientId: "bob", key });
  }
  await pool.query(
    `UPDATE ${table} SET created_at = '2026-01-01T00:00:00Z' WHERE recipient_id = 'bob'`,
  );
  const seen = [];
  let page = await bob.inbox({ limit: 1 });
  seen.push(...page.items.map(({ id }) => id));
  while (page.nextCursor !== null) {
    page = await bob.inbox({ limit: 1, cursor: page.nextCursor });
    seen.push(...page.items.map(({ id }) => id));
  }
  assert.equal(new Set(seen).size, 3);
});

void test("a host transaction that rolls back keeps the inbox entry and email intent out", async () => {
  let id;
  await assert.rejects(
    executor.transaction(async (tx) => {
      ({ id } = await north.inTransaction(tx).publish({ ...event, key: "rollback" }));
      throw new Error("host write failed");
    }),
    /host write failed/,
  );
  await assert.rejects(alice.deliveryStatus(id), { code: "NOT_FOUND" });
});

void test("retries keep the provider key and content stable and a concurrent drain skips the lease", async () => {
  const published = await north.publish({ ...event, key: "retry", defaults: emailed });
  const deliveries = [];
  let competing;
  const first = await notifications.deliverNext(async (delivery) => {
    deliveries.push(structuredClone(delivery));
    // Runs on another pooled connection while this worker holds the lease.
    competing = await notifications.deliverNext(async () => deliveries.push("duplicate"));
    throw new Error("provider acknowledgement lost for alice@example.com");
  });
  assert.deepEqual(first, { status: "retry", notificationId: published.id });
  assert.deepEqual(competing, { status: "idle" });
  assert.deepEqual(await alice.deliveryStatus(published.id), {
    status: "pending",
    attempts: 1,
    lastErrorCode: "SEND_FAILED",
  });
  await pool.query(`UPDATE ${table} SET available_at = clock_timestamp() WHERE id = $1`, [
    published.id,
  ]);
  const second = await notifications.deliverNext(async (delivery) => {
    deliveries.push(structuredClone(delivery));
  });
  assert.deepEqual(second, { status: "done", notificationId: published.id });
  assert.deepEqual(deliveries[0], deliveries[1]);
  assert.equal((await alice.deliveryStatus(published.id)).status, "sent");
});

void test("an expired lease can be reclaimed and the old token cannot settle the new attempt", async () => {
  const published = await north.publish({ ...event, key: "lease-recovery", defaults: emailed });
  assert.equal(
    (await store.claim("expired-token", null, 60_000, 5))?.notification.id,
    published.id,
  );
  await pool.query(`UPDATE ${table} SET available_at = clock_timestamp() WHERE id = $1`, [
    published.id,
  ]);
  assert.equal((await store.claim("replacement-token", null, 60_000, 5))?.attempt, 2);
  const sent = { state: "sent", delayMs: 0, errorCode: null };
  assert.deepEqual(await store.settle("expired-token", sent, null), { status: "lease_lost" });
  assert.equal((await alice.deliveryStatus(published.id)).status, "sending");
  assert.deepEqual(await store.settle("replacement-token", sent, null), { status: "settled" });
});

void test("settlement rechecks an injected clock after waiting on a read receipt", async () => {
  const clock = fakeClock("2000-01-01T00:00:00Z");
  const service = createNotifications({ store, clock });
  const { id } = await service
    .forTenant("north")
    .publish({ ...event, key: "late-read", defaults: emailed });
  const token = randomUUID();
  assert.equal((await store.claim(token, clock.now(), 120_000, 5)).notification.id, id);
  const sent = { state: "sent", delayMs: 0, errorCode: null };
  let settlement;
  await executor.transaction(async (tx) => {
    await service.forTenant("north").inTransaction(tx).forRecipient("alice").markRead(id);
    settlement = contend((other) =>
      store.inTransaction(other).settle(token, sent, clock.now(), clock),
    );
    await settlement.blocked();
    clock.advance(120_000);
  });
  assert.deepEqual(await settlement.result, { value: { status: "lease_lost" } });
  assert.deepEqual(await service.deliverNext(async () => {}), {
    status: "done",
    notificationId: id,
  });
});

void test("a final attempt whose lease expired fails without resending", async () => {
  const { id } = await north.publish({ ...event, key: "final-crash", defaults: emailed });
  await pool.query(
    `UPDATE ${table} SET email_state = 'sending', attempt = 5, lease = $2, available_at = '-infinity' WHERE id = $1`,
    [id, randomUUID()],
  );
  let sent = false;
  const step = await notifications.deliverNext(async () => {
    sent = true;
  });
  assert.deepEqual(step, { status: "failed", notificationId: id });
  assert.equal(sent, false);
  assert.deepEqual(await alice.deliveryStatus(id), {
    status: "failed",
    attempts: 5,
    lastErrorCode: "LEASE_EXPIRED",
  });
});

void test("constraints reject inconsistent email state", async () => {
  const { id } = await north.publish({ ...event, key: "constraints", defaults: emailed });
  for (const [state, attempt, lease, code] of [
    ["sending", 0, randomUUID(), null],
    ["sent", 0, null, null],
    ["suppressed", 1, null, null],
    ["pending", 0, randomUUID(), null],
    ["pending", 0, null, "not a code"],
  ]) {
    await assert.rejects(
      pool.query(
        `UPDATE ${table} SET email_state = $2, attempt = $3, lease = $4, last_error_code = $5 WHERE id = $1`,
        [id, state, attempt, lease, code],
      ),
      { code: "23514" },
    );
  }
});

void test("a markRead that waits for a concurrent markRead reports already_read, not NOT_FOUND", async () => {
  const { id } = await north.publish({ ...event, key: "read-race" });
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = executor.transaction(async (tx) => {
    ready.resolve(await north.inTransaction(tx).forRecipient("alice").markRead(id));
    await release.promise;
  });
  assert.deepEqual(await ready.promise, { status: "read" });
  const second = contend((tx) => north.inTransaction(tx).forRecipient("alice").markRead(id));
  try {
    await second.blocked();
  } finally {
    release.resolve();
    await first;
  }
  assert.deepEqual(await second.result, { value: { status: "already_read" } });
});

void test("invalid inbox dates and IDs are refused before reaching PostgreSQL", async () => {
  for (const position of [
    { at: "2026-02-30T00:00:00.000000Z", id: "x" },
    { at: "0000-01-01T00:00:00.000000Z", id: "x" },
    { at: "2026-02-01T00:00:00.000000Z", id: "a\0b" },
  ]) {
    const cursor = encodeCursor(position);
    await assert.rejects(alice.inbox({ cursor }), {
      code: "INVALID_INPUT",
      details: { path: "cursor", reason: "malformed" },
    });
  }
});

void test("a pending email past a lowered maxAttempts is sent once, not failed as LEASE_EXPIRED", async () => {
  const strict = createNotifications({
    store,
    retry: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0, multiplier: 1 },
  });
  const { id } = await north.publish({ ...event, key: "lowered-max", defaults: emailed });
  // Two failed attempts under the default policy leave the row pending with attempt 2. The
  // worker claims across tenants, so make this row the earliest due.
  await pool.query(
    `UPDATE ${table} SET attempt = 2, last_error_code = 'SEND_FAILED', available_at = '-infinity'
     WHERE id = $1`,
    [id],
  );
  let sent = 0;
  const step = await strict.deliverNext(async () => {
    sent += 1;
    throw new Error("provider down");
  });
  assert.deepEqual(step, { status: "failed", notificationId: id });
  assert.equal(sent, 1);
  assert.deepEqual(await alice.deliveryStatus(id), {
    status: "failed",
    attempts: 3,
    lastErrorCode: "SEND_FAILED",
  });
});

/** Columns, constraints and indexes of a schema, with the schema name factored out. */
async function describeSchema(name) {
  const columns = await pool.query(
    `SELECT table_name, ordinal_position, column_name, data_type, column_default, is_nullable
     FROM information_schema.columns WHERE table_schema = $1 AND table_name <> 'schema_migrations'
     ORDER BY table_name, ordinal_position`,
    [name],
  );
  const constraints = await pool.query(
    `SELECT conrelid::regclass::text AS owner, conname, pg_get_constraintdef(oid) AS definition
     FROM pg_constraint WHERE connamespace = $1::regnamespace ORDER BY conname`,
    [name],
  );
  const indexes = await pool.query(
    `SELECT indexname, indexdef FROM pg_indexes
     WHERE schemaname = $1 AND tablename <> 'schema_migrations' ORDER BY indexname`,
    [name],
  );
  const text = JSON.stringify({
    columns: columns.rows,
    constraints: constraints.rows.filter(({ owner }) => !owner.endsWith("schema_migrations")),
    indexes: indexes.rows,
  });
  return JSON.parse(text.replaceAll(`"${name}".`, "").replaceAll(`${name}.`, ""));
}

void test("pg and postgres.js replay each other's receipts and legacy string defaults", async () => {
  const database = postgres(connectionString, { onnotice() {} });
  try {
    const other = createNotifications({
      store: postgresNotificationsStore(fromPostgresJs(database), { schema }),
    }).forTenant("north");
    for (const [key, first, second] of [
      ["from-pg", north, other],
      ["from-postgres-js", other, north],
    ]) {
      const input = { ...event, key };
      const created = await first.publish(input);
      const duplicate = { ...created, status: "duplicate" };
      assert.deepEqual(await second.publish(input), duplicate);
      const { rows } = await pool.query(`SELECT defaults FROM ${table} WHERE id = $1`, [
        created.id,
      ]);
      assert.deepEqual(rows[0].defaults, input.defaults);

      // Earlier postgres.js releases stored a JSON string containing the defaults object.
      await pool.query(`UPDATE ${table} SET defaults = to_jsonb($1::text) WHERE id = $2`, [
        JSON.stringify(input.defaults),
        created.id,
      ]);
      assert.deepEqual(await second.publish(input), duplicate);
      await assert.rejects(second.publish({ ...input, defaults: emailed }), { code: "CONFLICT" });
    }
  } finally {
    await database.end();
  }
});

void test("text int4 counters report numbers and schedule transient retries", async () => {
  const textPool = new pg.Pool({
    connectionString,
    types: {
      getTypeParser(oid, format) {
        return oid === pg.types.builtins.INT4 ? String : pg.types.getTypeParser(oid, format);
      },
    },
  });
  try {
    const service = createNotifications({
      store: postgresNotificationsStore(fromPg(textPool), { schema }),
      // Claim only this tenant's mail, before the other tests' database-clock publications.
      clock: { now: () => new Date("2000-01-01T00:00:00Z") },
      retry: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0, multiplier: 1 },
    });
    const tenant = service.forTenant("text-counts");
    const { id } = await tenant.publish({ ...event, defaults: emailed });
    const recipient = tenant.forRecipient(event.recipientId);
    const first = await service.deliverNext(async () => {
      throw new Error("transient failure");
    });
    assert.deepEqual(first, { status: "retry", notificationId: id });
    assert.equal(await recipient.unreadCount(), 1);
    assert.deepEqual(await recipient.deliveryStatus(id), {
      status: "pending",
      attempts: 1,
      lastErrorCode: "SEND_FAILED",
    });
    assert.deepEqual(await service.deliverNext(async () => {}), {
      status: "done",
      notificationId: id,
    });
  } finally {
    await textPool.end();
  }
});

void test("the preview upgrade moves an installation into the schema migrate would create", async () => {
  const legacy = `legacy_${randomUUID().replaceAll("-", "")}`;
  const target = `upgraded_${randomUUID().replaceAll("-", "")}`;
  const previewSql = await readFile(
    new URL("./fixtures/preview-schema.sql", import.meta.url),
    "utf8",
  );
  const upgradeSql = await readFile(new URL("./fixtures/upgrade.sql", import.meta.url), "utf8");
  const upgrade = upgradeSql
    .replaceAll("public.", `${legacy}.`)
    .replaceAll(/\bnotifications\b/g, target);
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA ${legacy}`);
    await client.query(`SET search_path TO ${legacy}`);
    await client.query(previewSql);
    await client.query(
      `INSERT INTO makerkit_notification
         (id, tenant_id, recipient_id, event_key, topic, title, body, defaults, inbox, email_state, attempt, created_at)
       VALUES ('legacy-1', 'north', 'alice', 'old', 'invitations', 'Old', 'Old body',
         '{"inbox":true,"email":true}', true, 'pending', 0, 1767225600000)`,
    );
    await client.query("RESET search_path");
    await client.query(upgrade);
    await client.query(upgrade);
  } finally {
    client.release();
  }
  try {
    const result = await migrate({ executor, migrations, schema: target, baseline: 1 });
    assert.equal(result.version, 1);
    assert.equal(result.applied.length, 0);
    assert.deepEqual(await describeSchema(target), await describeSchema(schema));

    const upgraded = createNotifications({
      store: postgresNotificationsStore(executor, { schema: target }),
    });
    const inbox = upgraded.forTenant("north").forRecipient("alice");
    assert.deepEqual(
      (await inbox.inbox()).items.map(({ id, createdAt }) => ({ id, createdAt })),
      [{ id: "legacy-1", createdAt: "2026-01-01T00:00:00.000Z" }],
    );
    const step = await upgraded.deliverNext(async () => {});
    assert.deepEqual(step, { status: "done", notificationId: "legacy-1" });
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${legacy} CASCADE`);
    await pool.query(`DROP SCHEMA IF EXISTS ${target} CASCADE`);
  }
});
