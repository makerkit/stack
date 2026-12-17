import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import pg from "pg";
import postgres from "postgres";
import { Webhook } from "standardwebhooks";
import {
  createIntegrations,
  generateWebhookSecret,
  isIntegrationError,
  signWebhook,
} from "@makerkit/integrations";
import { migrations, postgresIntegrationStore } from "@makerkit/integrations/postgres";
import { encodeCursor } from "@makerkit/stack-kit";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import { fakeClock } from "@makerkit/stack-kit/testing";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
const schema = `integrations_${randomUUID().replaceAll("-", "")}`;
const q = (name) => `"${schema}".${name}`;
const pool = new pg.Pool({ connectionString });
const executor = fromPg(pool);
const store = postgresIntegrationStore(executor, { schema });
const integrations = createIntegrations({ store });
const tenant = (id) => integrations.forTenant(id);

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

const sub = {
  id: "ledger",
  endpoint: "https://example.org/events",
  eventTypes: ["posted"],
  keyId: "a",
};
const event = { id: "invoice-1", type: "posted", data: { amount: 3 } };
const secrets = { a: generateWebhookSecret(), b: generateWebhookSecret() };
function host(send) {
  return { resolveKey: async (_tenant, id) => secrets[id], send };
}
const oneShot = createIntegrations({
  store: postgresIntegrationStore(executor, { schema }),
  retry: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0, multiplier: 1 },
});
const makeDue = (tenantId) =>
  pool.query(`UPDATE ${q("delivery")} SET available = now() WHERE tenant = $1`, [tenantId]);

/** Holds a transaction open until `release` resolves, then rolls it back or commits. */
function openTransaction(work, { commit = false } = {}) {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const done = executor
    .transaction(async (tx) => {
      ready.resolve(await work(tx));
      await release.promise;
      if (!commit) throw new Error("rollback");
    })
    .catch((error) => {
      if (error.message !== "rollback") throw error;
    });
  return { ready: ready.promise, release: () => release.resolve(), done };
}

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
  return { blocked: async () => waitForLock(await pid.promise, () => finished), result };
}

async function waitForLock(backend, finished) {
  for (;;) {
    const { rows } = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
      [backend],
    );
    if (rows.length > 0) return;
    if (finished()) assert.fail("the contender finished without waiting for a lock");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

void test("publication rolls back with its caller, deduplicates concurrent writes and isolates tenants", async () => {
  for (const id of ["north", "south"]) await tenant(id).createSubscription(sub);
  await assert.rejects(
    executor.transaction(async (tx) => {
      await tenant("north").inTransaction(tx).enqueue(event);
      throw new Error("host write failed");
    }),
    /host write failed/,
  );
  assert.deepEqual((await tenant("north").listDeliveries()).items, []);
  const results = await Promise.all(
    Array.from({ length: 8 }, () => tenant("north").enqueue(event)),
  );
  for (const result of results) assert.deepEqual(result, { deliveries: 1 });
  assert.equal((await tenant("north").listDeliveries()).items.length, 1);
  assert.deepEqual((await tenant("south").listDeliveries()).items, []);
  await assert.rejects(tenant("north").enqueue({ ...event, data: null }), {
    code: "EVENT_CONFLICT",
  });
  await tenant("south").enqueue({ ...event, data: null });
  assert.deepEqual(new Set(await integrations.dueTenants()), new Set(["north", "south"]));
});

void test("a claimed delivery is exclusive, retries use the rotated key and replay keeps its identity", async () => {
  const client = tenant("rotation");
  await client.createSubscription(sub);
  await client.enqueue(event);
  const entered = Promise.withResolvers();
  const barrier = Promise.withResolvers();
  const messages = [];
  function verify(request, keyId) {
    assert.equal(request.headers["webhook-key-id"], keyId);
    new Webhook(secrets[keyId]).verify(request.body, request.headers);
    messages.push(request.body);
  }
  const first = client.deliverNext(
    host(async (request) => {
      entered.resolve(request);
      await barrier.promise;
      return 503;
    }),
  );
  const request = await entered.promise;
  try {
    verify(request, "a");
    assert.deepEqual(await client.deliverNext(host(async () => 200)), { status: "idle" });
    await client.updateSubscription(sub.id, { keyId: "b" });
  } finally {
    barrier.resolve();
  }
  assert.equal((await first).status, "retry");
  assert.deepEqual(await client.deliverNext(host(async () => 200)), { status: "idle" });
  await makeDue("rotation");
  await client.updateSubscription(sub.id, { enabled: false });
  assert.ok(!(await integrations.dueTenants()).includes("rotation"));
  assert.deepEqual(await client.deliverNext(host(async () => 200)), { status: "idle" });
  await client.updateSubscription(sub.id, { enabled: true });
  async function succeed() {
    let sent;
    const step = await client.deliverNext(
      host(async (req) => {
        sent = req;
        return 204;
      }),
    );
    assert.equal(step.status, "done");
    verify(sent, "b");
  }
  await succeed();
  const [delivery] = (await client.listDeliveries()).items;
  assert.equal(delivery.attempts, 2);
  assert.equal(delivery.lastStatus, 204);
  await assert.rejects(tenant("south").replay(delivery.id), { code: "NOT_FOUND" });
  assert.deepEqual(await client.replay(delivery.id), { status: "queued" });
  assert.deepEqual(await client.replay(delivery.id), { status: "already_queued" });
  await succeed();
  assert.equal(new Set(messages).size, 1);
});

void test("expired leases fence stale workers and exhaust the retry budget", async () => {
  const client = tenant("crash");
  await client.createSubscription(sub);
  await client.enqueue(event);
  const entered = Promise.withResolvers();
  const barrier = Promise.withResolvers();
  const stale = client.deliverNext(
    host(async () => {
      entered.resolve();
      await barrier.promise;
      return 200;
    }),
  );
  await entered.promise;
  try {
    for (let attempt = 2; attempt <= 5; attempt++) {
      await makeDue("crash");
      const step = await client.deliverNext(
        host(async () => {
          throw new Error("private");
        }),
      );
      assert.equal(step.status, attempt === 5 ? "failed" : "retry");
    }
  } finally {
    barrier.resolve();
  }
  assert.equal((await stale).status, "lease_lost");
  const [row] = (await client.listDeliveries()).items;
  assert.equal(row.status, "failed");
  assert.equal(row.lastFailure, "transport");
});

void test("recovers a crashed final attempt even when its subscription was paused", async () => {
  const client = tenant("last-crash");
  await client.createSubscription(sub);
  await client.enqueue(event);
  await pool.query(
    `UPDATE ${q("delivery")} SET status = 'sending', lease = gen_random_uuid(), attempts = 5,
       total_attempts = 5, final_attempt = true, available = now() WHERE tenant = $1`,
    ["last-crash"],
  );
  await client.updateSubscription(sub.id, { enabled: false });
  assert.ok((await integrations.dueTenants()).includes("last-crash"));
  assert.deepEqual(await client.deliverNext(host(async () => 200)), { status: "idle" });
  assert.ok(!(await integrations.dueTenants()).includes("last-crash"));
  const [row] = (await client.listDeliveries()).items;
  assert.equal(row.status, "failed");
  assert.equal(row.lastFailure, "lease_expired");
});

void test("a 410 Gone disables the subscription in the same statement as the settlement", async () => {
  const client = tenant("gone");
  await client.createSubscription(sub);
  await client.enqueue(event);
  await client.enqueue({ ...event, id: "invoice-2" });
  assert.equal((await client.deliverNext(host(async () => 410))).status, "failed");
  const [subscription] = await client.listSubscriptions();
  assert.equal(subscription.enabled, false);
  assert.match(subscription.disabledAt, /Z$/);
  assert.ok(!(await integrations.dueTenants()).includes("gone"));
});

void test("operator views omit key references and rejected URLs never reach storage", async () => {
  const client = tenant("public");
  for (const endpoint of [
    "https://example.org/events\0suffix",
    "https://example.org/events\ud800",
    "http://example.org",
    "https://user:password@example.org",
    "https://example.org?token=abc",
    "https://example.org/#secret",
  ]) {
    await assert.rejects(client.createSubscription({ ...sub, endpoint }), {
      code: "INVALID_INPUT",
    });
  }
  assert.deepEqual(await client.listSubscriptions(), []);
  await client.createSubscription(sub);
  assert.deepEqual(await client.listSubscriptions(), [
    {
      id: sub.id,
      endpoint: sub.endpoint,
      eventTypes: sub.eventTypes,
      enabled: true,
      disabledAt: null,
    },
  ]);
});

void test("cancellation stops a stuck key lookup before transport and releases its lease", async () => {
  const client = tenant("cancel");
  const controller = new AbortController();
  await client.createSubscription(sub);
  await client.enqueue(event);
  const entered = Promise.withResolvers();
  const key = Promise.withResolvers();
  let sends = 0;
  const run = client.deliverNext(
    {
      resolveKey: async (_tenant, _kid, signal) => {
        entered.resolve(signal);
        return key.promise;
      },
      send: async () => {
        sends++;
        return 200;
      },
    },
    controller.signal,
  );
  const shared = await entered.promise;
  controller.abort();
  assert.ok(shared.aborted);
  assert.equal((await run).status, "retry");
  key.resolve(secrets.a);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sends, 0);
  const [row] = (await client.listDeliveries()).items;
  assert.equal(row.status, "pending");
  assert.equal(row.lastStatus, null);
  assert.equal(row.lastFailure, "canceled");
});

void test("publication reports the original fanout across concurrent retry and pause", async () => {
  const client = tenant("fanout");
  await client.createSubscription(sub);
  for (const result of await Promise.all(Array.from({ length: 4 }, () => client.enqueue(event))))
    assert.deepEqual(result, { deliveries: 1 });
  await client.updateSubscription(sub.id, { enabled: false });
  assert.deepEqual(await client.enqueue(event), { deliveries: 1 });
  const later = { ...event, id: "invoice-2" };
  assert.deepEqual(await client.enqueue(later), { deliveries: 0 });
  await client.updateSubscription(sub.id, { enabled: true });
  assert.deepEqual(await client.enqueue(later), { deliveries: 0 });
});

async function inbound(overrides = {}) {
  const body =
    overrides.body ??
    JSON.stringify({
      version: 1,
      deliveryId: "delivery",
      eventId: "event",
      type: "posted",
      data: 3,
    });
  const timestamp = overrides.timestamp ?? String(Math.floor(Date.now() / 1000));
  const id = "delivery";
  return {
    source: "ledger",
    secret: secrets.a,
    id,
    timestamp,
    signature: await signWebhook(secrets.a, { id, timestamp, body }),
    ...overrides,
    body: new TextEncoder().encode(body),
  };
}

void test("concurrent receipt waits for the first writer before reporting duplicate", async () => {
  const client = tenant("race");
  const input = await inbound();
  const first = openTransaction(
    async (tx) => (await client.inTransaction(tx).receiveWebhook(input)).status,
    {
      commit: true,
    },
  );
  assert.equal(await first.ready, "new");
  const contender = contend(
    async (tx) => (await client.inTransaction(tx).receiveWebhook(input)).status,
  );
  try {
    // Barrier: PostgreSQL reports the contender's insert blocked on the first writer's row.
    await contender.blocked();
  } finally {
    first.release();
    await first.done;
  }
  assert.deepEqual(await contender.result, { value: "duplicate" });
  const resigned = await inbound({ timestamp: String(Math.floor(Date.now() / 1000) - 2) });
  assert.equal((await client.receiveWebhook(resigned)).status, "duplicate");
  const changed = await inbound({ body: new TextDecoder().decode(input.body) + " " });
  await assert.rejects(client.receiveWebhook(changed), (error) =>
    isIntegrationError(error, "RECEIPT_CONFLICT"),
  );
  assert.equal((await client.receiveWebhook({ ...input, source: "other" })).status, "new");
});

void test("keeps exponent-form payloads within the receiver budget and preserves signed bytes on replay", async () => {
  const client = tenant("organization/wire");
  await client.createSubscription(sub);
  await client.enqueue({ ...event, data: Array.from({ length: 4000 }, () => 1e-300) });
  const deliveries = [];
  const receiver = host(async ({ body, headers }) => {
    const receipt = await client.receiveWebhook({
      source: sub.id,
      secret: secrets.a,
      id: headers["webhook-id"],
      timestamp: headers["webhook-timestamp"],
      signature: headers["webhook-signature"],
      body: new TextEncoder().encode(body),
    });
    deliveries.push({ body, receipt });
    return 204;
  });
  assert.equal((await client.deliverNext(receiver)).status, "done");
  const [first] = (await client.listDeliveries()).items;
  assert.deepEqual(await client.replay(first.id), { status: "queued" });
  assert.equal((await client.deliverNext(receiver)).status, "done");
  assert.equal(deliveries[0].receipt.status, "new");
  assert.equal(deliveries[1].receipt.status, "duplicate");
  assert.equal(deliveries[0].body, deliveries[1].body);
});

void test("claims other pending work while an exhausted row is locked", async () => {
  const client = tenant("locked-exhaustion");
  await client.createSubscription(sub);
  await client.enqueue(event);
  await client.enqueue({ ...event, id: "next" });
  await pool.query(
    `UPDATE ${q("delivery")} SET status = 'sending', lease = gen_random_uuid(), attempts = 5,
       total_attempts = 5, final_attempt = true, available = now() WHERE tenant = $1 AND event = $2`,
    ["locked-exhaustion", event.id],
  );
  const worker = new pg.Pool({ connectionString, options: "-c lock_timeout=500" });
  const lock = openTransaction(async (tx) => {
    await tx.query(`SELECT id FROM ${q("delivery")} WHERE tenant = $1 AND event = $2 FOR UPDATE`, [
      "locked-exhaustion",
      event.id,
    ]);
  });
  try {
    await lock.ready;
    const workerClient = createIntegrations({
      store: postgresIntegrationStore(fromPg(worker), { schema }),
    }).forTenant("locked-exhaustion");
    assert.equal((await workerClient.deliverNext(host(async () => 204))).status, "done");
  } finally {
    lock.release();
    await lock.done;
    await worker.end();
  }
  assert.deepEqual(await client.deliverNext(host(async () => 204)), { status: "idle" });
  assert.equal((await client.listDeliveries({ status: "failed" })).items[0].eventId, event.id);
});

void test("a history page remains reachable after the cursor delivery is removed", async () => {
  const client = tenant("pruned-history");
  await client.createSubscription(sub);
  await client.enqueue(event);
  await client.enqueue({ ...event, id: "second" });
  const {
    items: [anchor],
    nextCursor,
  } = await client.listDeliveries({ limit: 1 });
  await pool.query(`DELETE FROM ${q("delivery")} WHERE tenant = $1 AND id = $2`, [
    "pruned-history",
    anchor.id,
  ]);
  const tail = await client.listDeliveries({ limit: 1, cursor: nextCursor });
  assert.equal(tail.items.length, 1);
  assert.notEqual(tail.items[0].id, anchor.id);
  const impossible = Buffer.from(
    JSON.stringify({ at: "2026-02-30T00:00:00.000000Z", id: anchor.id }),
  ).toString("base64url");
  await assert.rejects(client.listDeliveries({ cursor: impossible }), { code: "INVALID_INPUT" });
});

void test("concurrent delivery changes reconcile the durable tenant head after a rollback", async () => {
  const client = tenant("head-race");
  await client.createSubscription(sub);
  const first = openTransaction(async (tx) => {
    await client.inTransaction(tx).enqueue(event);
    return (await tx.query("SELECT pg_backend_pid() AS pid", [])).rows[0].pid;
  });
  const firstPid = await first.ready;
  assert.ok(!(await integrations.dueTenants()).includes("head-race"));
  const secondPid = Promise.withResolvers();
  const second = executor.transaction(async (tx) => {
    secondPid.resolve((await tx.query("SELECT pg_backend_pid() AS pid", [])).rows[0].pid);
    await client.inTransaction(tx).enqueue({ ...event, id: "second" });
  });
  try {
    const pid = await secondPid.promise;
    // Barrier: wait until PostgreSQL reports the second writer blocked on the first.
    for (;;) {
      const { rows } = await pool.query("SELECT $1 = ANY (pg_blocking_pids($2)) AS blocking", [
        firstPid,
        pid,
      ]);
      if (rows[0].blocking) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    first.release();
    await first.done;
  }
  await second;
  assert.ok((await integrations.dueTenants()).includes("head-race"));
  assert.deepEqual(
    (await client.listDeliveries()).items.map((row) => row.eventId),
    ["second"],
  );
  await client.updateSubscription(sub.id, { enabled: false });
  assert.ok(!(await integrations.dueTenants()).includes("head-race"));
  await client.updateSubscription(sub.id, { enabled: true });
  assert.ok((await integrations.dueTenants()).includes("head-race"));
  assert.equal((await client.deliverNext(host(async () => 204))).status, "done");
  assert.ok(!(await integrations.dueTenants()).includes("head-race"));
});

void test("readiness triggers stay bound to the installed schema", async () => {
  const otherSchema = `integrations_${randomUUID().replaceAll("-", "")}`;
  const other = createIntegrations({
    store: postgresIntegrationStore(executor, { schema: otherSchema }),
  });
  try {
    await migrate({ executor, migrations, schema: otherSchema });
    for (const service of [integrations, other]) {
      await service.forTenant("schema-scope").createSubscription(sub);
      await service.forTenant("schema-scope").enqueue(event);
    }
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO "${otherSchema}"`);
      await client.query(`UPDATE ${q("subscription")} SET enabled = false WHERE tenant = $1`, [
        "schema-scope",
      ]);
    } finally {
      client.release(true);
    }
    assert.equal((await integrations.dueTenants()).includes("schema-scope"), false);
    assert.equal((await other.dueTenants()).includes("schema-scope"), true);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${otherSchema}" CASCADE`);
  }
});

void test("a fixed-snapshot writer cannot overwrite a newer tenant schedule", async () => {
  const client = tenant("fixed-snapshot");
  await client.createSubscription({ ...sub, id: "earlier", eventTypes: ["early"] });
  await client.createSubscription({ ...sub, id: "later", eventTypes: ["late"] });
  await client.enqueue({ ...event, type: "early" });
  const snapshot = await pool.connect();
  try {
    await snapshot.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await snapshot.query(`SELECT available FROM ${q("tenant_ready")} WHERE tenant = $1`, [
      "fixed-snapshot",
    ]);
    await client.enqueue({ ...event, id: "later-event", type: "late" });
    await assert.rejects(
      snapshot.query(
        `UPDATE ${q("subscription")} SET enabled = false WHERE (tenant, id) = ($1, 'earlier')`,
        ["fixed-snapshot"],
      ),
      { code: "40001" },
    );
  } finally {
    await snapshot.query("ROLLBACK");
    snapshot.release();
  }
  await client.updateSubscription("earlier", { enabled: false });
  assert.equal((await integrations.dueTenants()).includes("fixed-snapshot"), true);
});

/** Columns, constraints, indexes, triggers and routines of a schema, without its name. */
async function describeSchema(name) {
  const query = async (text) => (await pool.query(text, [name])).rows;
  const description = {
    columns: await query(
      `SELECT table_name, ordinal_position, column_name, data_type, column_default, is_nullable
       FROM information_schema.columns WHERE table_schema = $1 AND table_name <> 'schema_migrations'
       ORDER BY table_name, ordinal_position`,
    ),
    constraints: await query(
      `SELECT conrelid::regclass::text AS owner, conname, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint WHERE connamespace = $1::regnamespace
         AND conrelid::regclass::text NOT LIKE '%schema_migrations'
       ORDER BY conname`,
    ),
    indexes: await query(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = $1 AND tablename <> 'schema_migrations' ORDER BY indexname`,
    ),
    triggers: await query(
      `SELECT tgname, tgrelid::regclass::text AS owner, pg_get_triggerdef(t.oid) AS definition
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE c.relnamespace = $1::regnamespace AND NOT tgisinternal ORDER BY tgname`,
    ),
    // Compare routine bodies without comments or layout, which the upgrade script may differ in.
    routines: (
      await query(
        `SELECT proname, proconfig, prosrc FROM pg_proc
         WHERE pronamespace = $1::regnamespace ORDER BY proname`,
      )
    ).map((row) => ({
      ...row,
      prosrc: row.prosrc
        .replaceAll(/--[^\n]*/g, "")
        .replaceAll(/\s+/g, " ")
        .trim(),
    })),
  };
  const text = JSON.stringify(description);
  return JSON.parse(text.replaceAll(`\\"${name}\\".`, "").replaceAll(`${name}.`, ""));
}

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
    .replaceAll(/\bintegrations\b/g, target);
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA ${legacy}`);
    await client.query(`SET search_path TO ${legacy}`);
    await client.query(previewSql);
    await client.query(
      `INSERT INTO makerkit_integration_subscription (tenant, id, endpoint, topics, key_id)
       VALUES ('north', 'ledger', 'https://example.org/events', '{posted}', 'a')`,
    );
    await client.query(
      `INSERT INTO makerkit_integration_event (tenant, id, topic, payload)
       VALUES ('north', 'old', 'posted', to_jsonb('{"amount":1}'::text)),
              ('north', 'stuck', 'posted', to_jsonb('3'::text)),
              ('north', 'no-history', 'posted', to_jsonb('3'::text))`,
    );
    await client.query(
      `INSERT INTO makerkit_integration_delivery (tenant, id, subscription, event, body, status, attempts, total_attempts, lease)
       VALUES ('north', gen_random_uuid(), 'ledger', 'old', '{"version":1,"data":{"amount":1}}', 'pending', 0, 0, NULL),
              ('north', gen_random_uuid(), 'ledger', 'stuck', '{"version":1,"data":"3"}', 'sending', 5, 5, gen_random_uuid())`,
    );
    await client.query("RESET search_path");
    await client.query(upgrade);
    await client.query(upgrade);
  } finally {
    client.release(true);
  }
  try {
    const result = await migrate({ executor, migrations, schema: target, baseline: 1 });
    assert.equal(result.version, 1);
    assert.deepEqual(result.applied, []);
    const upgradedSchema = await describeSchema(target);
    assert.deepEqual(
      [
        upgradedSchema.routines.length,
        upgradedSchema.triggers.length,
        upgradedSchema.indexes.length,
      ],
      [3, 4, 13],
    );
    assert.deepEqual(upgradedSchema, await describeSchema(schema));

    await pool.query(`UPDATE "${target}".delivery SET available = now() - interval '1 hour'`);
    const upgraded = createIntegrations({
      store: postgresIntegrationStore(executor, { schema: target }),
    });
    const north = upgraded.forTenant("north");
    assert.deepEqual(await north.enqueue({ ...event, id: "old", data: { amount: 1 } }), {
      deliveries: 1,
    });
    for (const id of ["stuck", "no-history"]) {
      assert.deepEqual(await north.enqueue({ ...event, id, data: "3" }), {
        deliveries: id === "stuck" ? 1 : 0,
      });
      await assert.rejects(north.enqueue({ ...event, id, data: 3 }), { code: "EVENT_CONFLICT" });
    }
    assert.deepEqual(await upgraded.dueTenants(), ["north"]);
    // The leased fifth attempt from 0.1 is a final attempt: it is reaped, not resent.
    const sent = [];
    const step = await north.deliverNext(
      host(async (request) => {
        sent.push(request.headers["webhook-id"]);
        return 204;
      }),
    );
    assert.equal(step.status, "done");
    assert.equal(sent.length, 1);
    const statuses = (await north.listDeliveries()).items.map(
      ({ eventId, status, lastFailure }) => ({
        eventId,
        status,
        lastFailure,
      }),
    );
    assert.deepEqual(
      statuses.sort((a, b) => a.eventId.localeCompare(b.eventId)),
      [
        { eventId: "old", status: "delivered", lastFailure: null },
        { eventId: "stuck", status: "failed", lastFailure: "lease_expired" },
      ],
    );
    assert.deepEqual(await north.deleteSubscription("ledger"), { status: "deleted" });
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${legacy} CASCADE`);
    await pool.query(`DROP SCHEMA IF EXISTS ${target} CASCADE`);
  }
});

void test("a replay that waits for a concurrent replay reports already_queued, not NOT_FOUND", async () => {
  const client = tenant("replay-race");
  await client.createSubscription(sub);
  await client.enqueue(event);
  const [{ id }] = (await client.listDeliveries()).items;
  await pool.query(`UPDATE ${q("delivery")} SET status = 'failed' WHERE tenant = $1`, [
    "replay-race",
  ]);
  const first = openTransaction((tx) => client.inTransaction(tx).replay(id), { commit: true });
  assert.deepEqual(await first.ready, { status: "queued" });
  const second = contend((tx) => client.inTransaction(tx).replay(id));
  try {
    await second.blocked();
  } finally {
    first.release();
    await first.done;
  }
  assert.deepEqual(await second.result, { value: { status: "already_queued" } });
  const delivery = await client.getDelivery(id);
  assert.equal(delivery.status, "pending");
  assert.equal(delivery.attempts, 0);
});

void test("a pending replay reports already_queued without rewriting the row", async () => {
  const client = tenant("replay-pending");
  await client.createSubscription(sub);
  await client.enqueue(event);
  const [{ id }] = (await client.listDeliveries()).items;
  const revision = async () =>
    (await pool.query(`SELECT xmin::text AS xmin FROM ${q("delivery")} WHERE id = $1`, [id]))
      .rows[0].xmin;
  const before = await revision();
  assert.deepEqual(await client.replay(id), { status: "already_queued" });
  assert.equal(await revision(), before);
});

/** Claims tenant `tenantId`'s only delivery as its final attempt. */
async function claimFinal(tenantId, leaseMs = 60_000) {
  await tenant(tenantId).createSubscription(sub);
  await tenant(tenantId).enqueue(event);
  return store.claim(tenantId, { now: null, leaseMs, maxAttempts: 1 });
}
const httpFailure = {
  status: "failed",
  httpStatus: 500,
  failure: "http",
  delayMs: 0,
  disableSubscription: false,
};
const replayState = async (id) =>
  (
    await pool.query(
      `SELECT status, attempts, final_attempt, replay_requested FROM ${q("delivery")} WHERE id = $1`,
      [id],
    )
  ).rows[0];
const requeued = { status: "pending", attempts: 0, final_attempt: false, replay_requested: false };

void test("a replay that waits for a failing settle or the reaper decides from the committed row", async () => {
  const writers = {
    "replay-after-settle": (tx, claim) =>
      store.inTransaction(tx).settle("replay-after-settle", claim, httpFailure, null),
    "replay-after-reaper": (tx) =>
      store.inTransaction(tx).reapExpiredFinalAttempts("replay-after-reaper", null),
  };
  for (const [tenantId, write] of Object.entries(writers)) {
    const claim = await claimFinal(tenantId);
    if (tenantId === "replay-after-reaper") await makeDue(tenantId);
    const writer = openTransaction((tx) => write(tx, claim), { commit: true });
    await writer.ready;
    const replay = contend((tx) => store.inTransaction(tx).replay(tenantId, claim.id, null));
    try {
      await replay.blocked();
    } finally {
      writer.release();
      await writer.done;
    }
    assert.deepEqual(await replay.result, { value: { status: "queued" } }, tenantId);
    assert.deepEqual(await replayState(claim.id), requeued, tenantId);
  }
});

void test("a replay that waits behind a claim is remembered", async () => {
  await tenant("replay-behind-claim").createSubscription(sub);
  await tenant("replay-behind-claim").enqueue(event);
  const claiming = openTransaction(
    (tx) =>
      store
        .inTransaction(tx)
        .claim("replay-behind-claim", { now: null, leaseMs: 60_000, maxAttempts: 1 }),
    { commit: true },
  );
  const claim = await claiming.ready;
  const replay = contend((tx) =>
    store.inTransaction(tx).replay("replay-behind-claim", claim.id, null),
  );
  try {
    await replay.blocked();
  } finally {
    claiming.release();
    await claiming.done;
  }
  assert.deepEqual(await replay.result, { value: { status: "already_queued" } });
  assert.equal((await replayState(claim.id)).replay_requested, true);
  // The final attempt fails, and the remembered replay requeues the delivery.
  assert.deepEqual(await store.settle("replay-behind-claim", claim, httpFailure, null), {
    status: "settled",
    deliveryStatus: "pending",
  });
  assert.deepEqual(await replayState(claim.id), requeued);
});

void test("a failing settle that waits for an in-flight replay requeues the delivery", async () => {
  const claim = await claimFinal("settle-after-replay");
  const replay = openTransaction(
    (tx) => store.inTransaction(tx).replay("settle-after-replay", claim.id, null),
    { commit: true },
  );
  assert.deepEqual(await replay.ready, { status: "already_queued" });
  const settle = contend((tx) =>
    store.inTransaction(tx).settle("settle-after-replay", claim, httpFailure, null),
  );
  try {
    await settle.blocked();
  } finally {
    replay.release();
    await replay.done;
  }
  assert.deepEqual(await settle.result, {
    value: { status: "settled", deliveryStatus: "pending" },
  });
  assert.deepEqual(await replayState(claim.id), requeued);
});

void test("a replay during a failing final attempt requeues the delivery instead of dropping it", async () => {
  const client = oneShot.forTenant("replay-inflight");
  await client.createSubscription(sub);
  await client.enqueue(event);
  let replayed;
  const failing = await client.deliverNext(
    host(async (request) => {
      replayed = await client.replay(request.headers["webhook-id"]);
      return 500;
    }),
  );
  assert.deepEqual(replayed, { status: "already_queued" });
  assert.equal(failing.status, "retry");
  const [requeued] = (await client.listDeliveries()).items;
  assert.equal(requeued.status, "pending");
  assert.equal(requeued.attempts, 0);
  assert.equal(requeued.totalAttempts, 1);
  assert.equal(requeued.lastFailure, "http");

  // A 410 still disables the subscription, but the replayed delivery waits for re-enabling.
  const gone = await client.deliverNext(
    host(async (request) => {
      await client.replay(request.headers["webhook-id"]);
      return 410;
    }),
  );
  assert.equal(gone.status, "retry");
  assert.equal((await client.listSubscriptions())[0].enabled, false);
  assert.equal((await client.getDelivery(requeued.id)).status, "pending");
  await client.updateSubscription(sub.id, { enabled: true });

  // A successful attempt satisfies the replay: the delivery is not sent again.
  const done = await client.deliverNext(
    host(async (request) => {
      await client.replay(request.headers["webhook-id"]);
      return 204;
    }),
  );
  assert.equal(done.status, "done");
  const delivered = await client.getDelivery(requeued.id);
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.totalAttempts, 3);
  assert.deepEqual(await client.deliverNext(host(async () => 204)), { status: "idle" });
});

void test("a replay during a crashed final attempt is requeued by the reaper, not failed", async () => {
  const client = tenant("replay-reaped");
  await client.createSubscription(sub);
  await client.enqueue(event);
  await pool.query(
    `UPDATE ${q("delivery")} SET status = 'sending', lease = gen_random_uuid(), attempts = 5,
       total_attempts = 5, final_attempt = true, available = now() + interval '1 hour'
     WHERE tenant = $1`,
    ["replay-reaped"],
  );
  const [{ id }] = (await client.listDeliveries()).items;
  assert.deepEqual(await client.replay(id), { status: "already_queued" });
  await makeDue("replay-reaped");
  const sent = [];
  const step = await client.deliverNext(
    host(async (request) => {
      sent.push(request.headers["webhook-id"]);
      return 204;
    }),
  );
  assert.deepEqual(step, { status: "done", deliveryId: id });
  assert.deepEqual(sent, [id]);
  const delivery = await client.getDelivery(id);
  assert.equal(delivery.status, "delivered");
  assert.equal(delivery.attempts, 1);
  assert.equal(delivery.totalAttempts, 6);
});

void test("enqueue racing deleteSubscription produces no delivery instead of a foreign key error", async () => {
  const client = tenant("delete-race");
  await client.createSubscription(sub);
  const deleting = openTransaction((tx) => client.inTransaction(tx).deleteSubscription(sub.id), {
    commit: true,
  });
  assert.deepEqual(await deleting.ready, { status: "deleted" });
  const enqueued = contend((tx) => client.inTransaction(tx).enqueue(event));
  try {
    await enqueued.blocked();
  } finally {
    deleting.release();
    await deleting.done;
  }
  assert.deepEqual(await enqueued.result, { value: { deliveries: 0 } });
  assert.deepEqual(await client.listSubscriptions(), []);

  // The other order: the delete waits for the enqueue, then cascades to its delivery.
  await client.createSubscription(sub);
  const publishing = openTransaction(
    (tx) => client.inTransaction(tx).enqueue({ ...event, id: "invoice-2" }),
    { commit: true },
  );
  assert.deepEqual(await publishing.ready, { deliveries: 1 });
  const deleted = contend((tx) => client.inTransaction(tx).deleteSubscription(sub.id));
  try {
    await deleted.blocked();
  } finally {
    publishing.release();
    await publishing.done;
  }
  assert.deepEqual(await deleted.result, { value: { status: "deleted" } });
  assert.deepEqual((await client.listDeliveries()).items, []);
});

void test("a tampered cursor with year 0000 is refused as INVALID_INPUT before reaching SQL", async () => {
  const client = tenant("cursor");
  for (const at of ["0000-01-01T00:00:00.000000Z", "2026-02-30T00:00:00.000000Z"]) {
    const cursor = encodeCursor({ at, id: randomUUID() });
    await assert.rejects(client.listDeliveries({ cursor }), {
      code: "INVALID_INPUT",
      details: { path: "cursor", reason: "malformed" },
    });
  }
});

void test("a joined publication racing a subscription delete fails with a retryable 40P01, never corrupts", async () => {
  // Documented in the README: the delete locks the subscription and then the tenant's
  // schedule row, while a publication takes them in the other order.
  const tenantId = "delete-deadlock";
  const client = tenant(tenantId);
  await client.createSubscription(sub);
  await client.createSubscription({ ...sub, id: "other", eventTypes: ["other"] });
  await client.enqueue({ ...event, id: "earlier", type: "other" });
  const publisher = await pool.connect();
  const deleter = await pool.connect();
  const asExecutor = (connection) => ({ query: (text, values) => connection.query(text, values) });
  const outcome = (promise) =>
    promise.then(
      (value) => ({ value }),
      (error) => ({ error: error.code ?? error.message }),
    );
  try {
    await publisher.query("BEGIN");
    await deleter.query("BEGIN");
    const publishing = client.inTransaction(asExecutor(publisher));
    // Holds the tenant's schedule row through the readiness trigger.
    assert.deepEqual(await publishing.enqueue(event), { deliveries: 1 });
    const deleterPid = (await deleter.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const deleting = outcome(client.inTransaction(asExecutor(deleter)).deleteSubscription("other"));
    for (;;) {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
        [deleterPid],
      );
      if (rows.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const republishing = outcome(publishing.enqueue({ ...event, id: "later", type: "other" }));
    const results = await Promise.all([republishing, deleting]);
    assert.deepEqual(
      results.filter((result) => "error" in result).map((result) => result.error),
      ["40P01"],
    );
    await publisher.query(results[0].error ? "ROLLBACK" : "COMMIT");
    await deleter.query(results[1].error ? "ROLLBACK" : "COMMIT");
  } finally {
    await publisher.query("ROLLBACK").catch(() => {});
    await deleter.query("ROLLBACK").catch(() => {});
    publisher.release();
    deleter.release();
  }
  // The survivor committed whole; retrying the loser succeeds.
  const subscriptions = (await client.listSubscriptions()).map(({ id }) => id);
  if (subscriptions.includes("other")) await client.deleteSubscription("other");
  else await client.enqueue({ ...event, id: "later", type: "other" });
  assert.deepEqual(
    (await client.listSubscriptions()).map(({ id }) => id),
    [sub.id],
  );
});

void test("a joined client or store cannot dispatch an event that may roll back", async () => {
  const client = tenant("uncommitted");
  await client.createSubscription(sub);
  const sent = [];
  const transport = host(async ({ body }) => {
    sent.push(body);
    return 204;
  });
  await assert.rejects(
    executor.transaction(async (tx) => {
      const joined = client.inTransaction(tx);
      await joined.enqueue(event);
      const rebound = createIntegrations({ store: store.inTransaction(tx) }).forTenant(
        "uncommitted",
      );
      for (const worker of [joined, rebound]) {
        await assert.rejects(worker.deliverNext(transport), { code: "ROOT_STORE_REQUIRED" });
      }
      throw new Error("abort publication");
    }),
    /abort publication/,
  );
  assert.deepEqual(sent, []);
  assert.deepEqual((await client.listDeliveries()).items, []);
  assert.throws(() => client.inTransaction(executor), { code: "TRANSACTION_REQUIRED" });
  const queryOnly = { query: executor.query.bind(executor) };
  assert.throws(() => postgresIntegrationStore(queryOnly).inTransaction(queryOnly), {
    code: "TRANSACTION_REQUIRED",
  });
});

void test("pg and postgres.js agree on JSON identity in both directions", async () => {
  const native = postgres(connectionString, { max: 1 });
  try {
    const js = createIntegrations({
      store: postgresIntegrationStore(fromPostgresJs(native), { schema }),
    });
    for (const [first, other, name] of [
      [integrations, js, "pg-first"],
      [js, integrations, "js-first"],
    ]) {
      const publisher = first.forTenant(name);
      const reader = other.forTenant(name);
      await publisher.createSubscription(sub);
      for (const [id, data, different] of [
        ["object", { amount: 3 }, '{"amount":3}'],
        ["string", "3", 3],
        ["number", 3, "3"],
        ["null", null, "null"],
      ]) {
        const input = { ...event, id, data };
        assert.deepEqual(await publisher.enqueue(input), { deliveries: 1 });
        assert.deepEqual(await reader.enqueue(input), { deliveries: 1 });
        await assert.rejects(reader.enqueue({ ...input, data: different }), {
          code: "EVENT_CONFLICT",
        });
      }
      await publisher.deleteSubscription(sub.id);
      assert.deepEqual(await reader.enqueue({ ...event, id: "object" }), { deliveries: 1 });
      assert.deepEqual((await reader.listDeliveries()).items, []);
    }
  } finally {
    await native.end();
  }
});

void test("driver text parsers preserve numeric results and transient retries", async () => {
  const textPool = new pg.Pool({
    connectionString,
    types: {
      getTypeParser(oid, format) {
        return [20, 23, 701].includes(oid) ? String : pg.types.getTypeParser(oid, format);
      },
    },
  });
  try {
    const client = createIntegrations({
      store: postgresIntegrationStore(fromPg(textPool), { schema }),
    }).forTenant("text-counters");
    await client.createSubscription(sub);
    assert.deepEqual(await client.enqueue(event), { deliveries: 1 });
    assert.deepEqual(await client.enqueue(event), { deliveries: 1 });
    const step = await client.deliverNext(host(async () => 503));
    assert.equal(step.status, "retry");
    const item = await client.getDelivery(step.deliveryId);
    assert.equal(item.attempts, 1);
    assert.equal(item.totalAttempts, 1);
    assert.equal(item.lastStatus, 503);
    assert.deepEqual((await client.listDeliveries()).items, [item]);
  } finally {
    await textPool.end();
  }
});

for (const kind of ["row", "table"]) {
  void test(`settlement rechecks time after a ${kind} lock wait`, async () => {
    const id = `settlement-lock-${kind}`;
    const clock = fakeClock();
    const client = createIntegrations({ store, clock }).forTenant(id);
    await client.createSubscription(sub);
    await client.enqueue(event);
    const claim = await store.claim(id, { now: clock.now(), leaseMs: 60_000, maxAttempts: 1 });
    const lock = openTransaction((tx) =>
      kind === "table"
        ? tx.query(`LOCK TABLE ${q("delivery")} IN ACCESS EXCLUSIVE MODE`, [])
        : tx.query(`SELECT id FROM ${q("delivery")} WHERE tenant = $1 FOR UPDATE`, [id]),
    );
    await lock.ready;
    const pending = contend((tx) =>
      store.inTransaction(tx).settle(id, claim, httpFailure, clock.now(), clock),
    );
    try {
      await pending.blocked();
      clock.advance(60_000);
    } finally {
      lock.release();
      await lock.done;
    }
    assert.deepEqual(await pending.result, { value: { status: "lease_lost" } });
    assert.equal((await client.getDelivery(claim.id)).status, "sending");
  });
}

void test("an expired claim cannot dispatch after a readiness trigger wait", async () => {
  const id = "trigger-wait";
  const worker = new pg.Client({ connectionString });
  await worker.connect();
  try {
    const clock = fakeClock();
    const client = createIntegrations({
      store: postgresIntegrationStore(fromPg(worker), { schema }),
      clock,
    }).forTenant(id);
    await client.createSubscription(sub);
    await client.enqueue(event);
    const lock = openTransaction((tx) =>
      client.inTransaction(tx).enqueue({ ...event, id: "later" }),
    );
    await lock.ready;
    let finished = false;
    const sent = [];
    const step = client
      .deliverNext(
        host(async ({ body }) => {
          sent.push(body);
          return 204;
        }),
      )
      .finally(() => {
        finished = true;
      });
    try {
      await waitForLock(worker.processID, () => finished);
      clock.advance(60_000);
    } finally {
      lock.release();
      await lock.done;
    }
    assert.equal((await step).status, "lease_lost");
    assert.deepEqual(sent, []);
    assert.equal((await client.deliverNext(host(async () => 204))).status, "done");
  } finally {
    await worker.end();
  }
});

void test("time spent waiting for a pooled connection counts against the lease", async () => {
  const single = new pg.Pool({ connectionString, max: 1 });
  try {
    const clock = fakeClock();
    const client = createIntegrations({
      store: postgresIntegrationStore(fromPg(single), { schema }),
      clock,
    }).forTenant("pool-wait");
    await client.createSubscription(sub);
    await client.enqueue(event);
    // Occupy the only connection after the worker has finished its pre-send checks.
    const occupied = Promise.withResolvers();
    let finished = false;
    const step = client
      .deliverNext(
        host(async () => {
          occupied.resolve(await single.connect());
          return 410;
        }),
      )
      .finally(() => {
        finished = true;
      });
    const connection = await Promise.race([
      occupied.promise,
      step.then(() => assert.fail("the worker stopped before reaching the sender")),
    ]);
    try {
      while (single.waitingCount === 0) {
        if (finished) assert.fail("the worker finished without waiting for the pool");
        await new Promise((resolve) => setImmediate(resolve));
      }
      clock.advance(60_000);
    } finally {
      connection.release();
    }
    assert.equal((await step).status, "lease_lost");
    assert.equal((await client.listSubscriptions())[0].enabled, true);
    assert.equal((await client.deliverNext(host(async () => 204))).status, "done");
  } finally {
    await single.end();
  }
});

void test("the preview repair covers deleted history even after restoring its count", async () => {
  const target = `receipts_${randomUUID().replaceAll("-", "")}`;
  const inspect = `SELECT tenant, id FROM ${target}.event
    WHERE jsonb_typeof(payload) = 'string'
      AND NOT EXISTS (SELECT 1 FROM ${target}.delivery d
                      WHERE d.tenant = event.tenant AND d.event = event.id)`;
  const repair = `UPDATE ${target}.event SET payload = $3::text::jsonb
    WHERE tenant = $1 AND id = $2 AND jsonb_typeof(payload) = 'string'`;
  try {
    await migrate({ executor, migrations, schema: target });
    await pool.query(`INSERT INTO ${target}.event (tenant, id, topic, payload, delivery_count)
       VALUES ('north', 'old', 'posted', to_jsonb('3'::text), 1),
              ('south', 'old', 'posted', to_jsonb('3'::text), 0)`);
    assert.deepEqual((await pool.query(inspect)).rows.map((row) => row.tenant).sort(), [
      "north",
      "south",
    ]);
    assert.equal((await pool.query(repair, ["north", "old", "3"])).rowCount, 1);
    const upgraded = createIntegrations({
      store: postgresIntegrationStore(executor, { schema: target }),
    });
    assert.deepEqual(await upgraded.forTenant("north").enqueue({ ...event, id: "old", data: 3 }), {
      deliveries: 1,
    });
    assert.deepEqual(
      await upgraded.forTenant("south").enqueue({ ...event, id: "old", data: "3" }),
      { deliveries: 0 },
    );
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${target} CASCADE`);
  }
});
