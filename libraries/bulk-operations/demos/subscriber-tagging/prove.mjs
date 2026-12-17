import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { isBulkOperationsError } from "@makerkit/bulk-operations";
import { migrations } from "@makerkit/bulk-operations/postgres";
import { migrate, sqlSession } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { actorId, batchSize, confirm, snapshot, subscriberTagging, work } from "./app.mjs";

const url = new URL(process.env.STACK_TEST_DATABASE_URL);
assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
assert.ok(
  ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname),
  "Use disposable loopback PostgreSQL",
);
assert.equal(url.search, "");
const size = Number(process.env.BULK_PROOF_ROWS ?? 50_000);
assert.ok(Number.isInteger(size) && size >= batchSize * 3 && size <= 50_000);
const schema = `bulk_proof_${randomUUID().replaceAll("-", "")}`;
const notFound = (error) => isBulkOperationsError(error, "NOT_FOUND");

const observer = new pg.Client({ connectionString: url.href });
const first = new pg.Client({ connectionString: url.href });
let firstEnded = false;
const second = new pg.Client({ connectionString: url.href });
await observer.connect();
try {
  // The library and the demo's tables share one throwaway schema.
  await migrate({ executor: fromPg(observer), migrations, schema });
  await Promise.all([first.connect(), second.connect()]);
  for (const connection of [observer, first, second]) {
    await connection.query(`set search_path to "${schema}"`);
    await connection.query("set statement_timeout to '30s'");
  }
  await observer.query(await readFile(new URL("./schema.sql", import.meta.url), "utf8"));
  const reader = subscriberTagging(observer, schema).service;
  const report = (scope) => reader.forTenant(scope.tenantId).report({ runId: scope.runId });
  const items = (scope, options) =>
    reader.forTenant(scope.tenantId).items({ runId: scope.runId, ...options });

  await observer.query(
    "insert into workspace_operator values ('east', $1, true), ('east', 'another', true), ('west', $1, true)",
    [actorId],
  );
  await observer.query(
    "insert into subscriber (workspace, id) select 'east', lpad(n::text, 6, '0') from generate_series(1, $1::int) n",
    [size],
  );
  await observer.query(
    `insert into subscriber (workspace, id, status, signed_up) values
      ('west', '000001', 'active', '2025-03-01'),
      ('east', 'old', 'active', '2024-03-01'),
      ('east', 'paused', 'paused', '2025-03-01')`,
  );
  await observer.query(
    "update subscriber set tagged = true where workspace = 'east' and id = '000004'",
  );
  await observer.query(
    "update subscriber set blocked = true where workspace = 'east' and id = '000005'",
  );
  await observer.query(
    "update subscriber set withheld = true where workspace = 'east' and id = '000006'",
  );

  const scope = { tenantId: "east", runId: "review" };
  await assert.rejects(
    snapshot(
      first,
      schema,
      { ...scope, runId: "overflow" },
      { mode: "preview", maxItems: size - 1 },
    ),
    (error) => isBulkOperationsError(error, "TOO_MANY_ITEMS"),
  );
  await assert.rejects(report({ ...scope, runId: "overflow" }), notFound);

  const previewStarted = performance.now();
  assert.deepEqual(await snapshot(first, schema, scope, { mode: "preview" }), {
    status: "created",
    total: size,
  });
  const previewMs = performance.now() - previewStarted;
  const preview = await report(scope);
  assert.equal(preview.status, "preview");
  assert.equal(preview.remaining, size);
  assert.equal((await work(first, schema, scope, 0)).status, "idle");

  await observer.query("insert into subscriber (workspace, id) values ('east', 'new')");
  await observer.query(
    `update subscriber set version = version + 1, status = 'paused'
      where workspace = 'east' and id in ('000001', '000003')`,
  );
  const foreignScope = { ...scope, tenantId: "west" };
  await assert.rejects(report(foreignScope), notFound);
  assert.deepEqual(await items(foreignScope, { limit: 10 }), { items: [], nextCursor: null });
  await assert.rejects(confirm(first, schema, foreignScope), notFound);
  await assert.rejects(confirm(first, schema, scope, "another"), (error) =>
    isBulkOperationsError(error, "FORBIDDEN"),
  );
  assert.deepEqual(await confirm(first, schema, scope), { status: "confirmed" });
  assert.deepEqual(await confirm(second, schema, scope), { status: "already_confirmed" });

  const executionStarted = performance.now();
  await assert.rejects(work(first, schema, scope, 0, { failEnqueue: true }), /delivery failure/);
  assert.equal((await report(scope)).done, 0);
  assert.equal(
    (await observer.query("select count(*)::int as n from subscriber where writes > 0")).rows[0].n,
    0,
  );
  assert.deepEqual((await observer.query("select checkpoint from tag_delivery")).rows, [
    { checkpoint: 0 },
  ]);

  // Hold worker one's claim and establish that worker two is waiting on it.
  const claimed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const {
    rows: [{ pid: firstPid }],
  } = await first.query("select pg_backend_pid() as pid");
  const {
    rows: [{ pid: secondPid }],
  } = await second.query("select pg_backend_pid() as pid");
  assert.notEqual(firstPid, secondPid);
  const winner = work(first, schema, scope, 0, {
    afterClaim: async () => {
      claimed.resolve();
      await release.promise;
    },
  });
  await Promise.race([claimed.promise, winner]);
  const competing = work(second, schema, scope, 0);
  let blocked = false;
  try {
    const until = performance.now() + 5_000;
    while (performance.now() < until) {
      const {
        rows: [result],
      } = await observer.query("select $1::integer = any(pg_blocking_pids($2)) as blocked", [
        firstPid,
        secondPid,
      ]);
      if (result.blocked) {
        blocked = true;
        break;
      }
      await setImmediate();
    }
  } finally {
    release.resolve();
    // Discard the committed runner response, as a lost acknowledgement would.
    await winner;
  }
  assert.ok(blocked);
  assert.equal((await competing).status, "idle");
  assert.equal((await work(second, schema, scope, 0)).status, "idle");

  // Stop dispatching and disconnect the first worker, then resume from durable state.
  await first.end();
  firstEnded = true;
  let checkpoint = (await report(scope)).done;
  assert.equal(checkpoint, batchSize);
  while (checkpoint < size) {
    const delivery = await observer.query(
      "select checkpoint from tag_delivery where workspace = $1 and run_id = $2 and checkpoint = $3",
      [scope.tenantId, scope.runId, checkpoint],
    );
    assert.equal(delivery.rows.length, 1);
    const result = await work(second, schema, scope, delivery.rows[0].checkpoint);
    assert.equal(result.done, Math.min(checkpoint + batchSize, size));
    checkpoint = result.done;
  }
  const executionMs = performance.now() - executionStarted;

  const final = await report(scope);
  const { createdAt, updatedAt, ...counts } = final;
  assert.ok(Date.parse(updatedAt) >= Date.parse(createdAt));
  assert.deepEqual(counts, {
    runId: "review",
    action: "tag-subscribers",
    version: "1",
    actorId,
    mode: "preview",
    status: "done",
    code: null,
    done: size,
    total: size,
    remaining: 0,
    changed: size - 5,
    refused: 2,
    stale: 2,
    unchanged: 1,
  });
  let cursor = null;
  let reconciled = 0;
  do {
    const page = await items(scope, { cursor, limit: 701 });
    const records = await observer.query(
      "select id, tagged, writes from subscriber where workspace = 'east' and id = any($1::text[]) order by id",
      [page.items.map(({ recordId }) => recordId)],
    );
    assert.equal(records.rows.length, page.items.length);
    for (const [index, item] of page.items.entries()) {
      const { id, tagged, writes } = records.rows[index];
      assert.equal(item.recordId, id);
      assert.equal(writes, item.outcome === "changed" ? 1 : 0);
      assert.equal(tagged, item.outcome === "changed" || item.outcome === "unchanged");
      if (item.outcome === "refused") {
        assert.equal(item.code, id === "000005" ? "manual_hold" : null);
      }
    }
    reconciled += page.items.length;
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.equal(reconciled, size);
  assert.deepEqual(
    (
      await observer.query(
        "select distinct writes from subscriber where workspace = 'west' or id in ('new', 'old', 'paused')",
      )
    ).rows,
    [{ writes: 0 }],
  );

  await observer.query(
    "insert into subscriber (workspace, id) values ('west', '000002'), ('west', '000003')",
  );
  // The same snapshot identity can race or be retried after its response is lost.
  const retryScope = { tenantId: "west", runId: "retry-snapshot" };
  const claims = await Promise.all(
    [second, observer].map((client) => snapshot(client, schema, retryScope, { mode: "queue" })),
  );
  assert.deepEqual(claims.map((result) => result.status).sort(), ["already_exists", "created"]);
  assert.deepEqual(await snapshot(second, schema, retryScope, { mode: "preview", maxItems: 1 }), {
    status: "already_exists",
  });
  assert.equal((await report(retryScope)).total, 3);
  assert.equal(
    (
      await observer.query(
        "select count(*)::int as n from tag_delivery where workspace = $1 and run_id = $2",
        [retryScope.tenantId, retryScope.runId],
      )
    ).rows[0].n,
    1,
  );
  await assert.rejects(work(second, schema, retryScope, undefined), (error) =>
    isBulkOperationsError(error, "INVALID_INPUT"),
  );
  assert.equal((await report(retryScope)).done, 0);

  // Two runs batched concurrently on one transaction share its savepoint stack, so the
  // service runs them in sequence. This host executor has no savepoint(), so the adapter
  // issues SAVEPOINT statements itself.
  const siblingScope = { ...retryScope, runId: "sibling" };
  await snapshot(second, schema, siblingScope, { mode: "queue" });
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  await second.query("create temporary table committed_sibling (record_id text primary key)");
  const executor = fromPg(second);
  await executor.transaction(async (client) => {
    let queriesWhilePaused = 0;
    let paused = false;
    // A host wrapper copies the session identity, so batches through it queue on the connection.
    const tx = {
      [sqlSession]: client[sqlSession],
      query: (text, params) => {
        if (paused) queriesWhilePaused++;
        return client.query(text, params);
      },
    };
    const run = (target, mutate) =>
      subscriberTagging(second, schema, { mutate })
        .service.forTenant(target.tenantId)
        .inTransaction(tx)
        .batch({ runId: target.runId, expectedDone: 0, batchSize: 3 });
    const outer = run(retryScope, async () => {
      paused = true;
      entered.resolve();
      await resume.promise;
      paused = false;
      return "stale";
    });
    await Promise.race([entered.promise, outer]);
    const sibling = run(siblingScope, async ({ tx: itemTx, item }) => {
      await itemTx.query("insert into committed_sibling values ($1)", [item.recordId]);
      return "changed";
    });
    await setImmediate();
    resume.resolve();
    const settled = await Promise.all([outer, sibling]);
    assert.deepEqual(
      settled.map((result) => result.status),
      ["done", "done"],
    );
    assert.equal(queriesWhilePaused, 0);
  });
  assert.equal((await report(retryScope)).stale, 3);
  assert.equal((await report(siblingScope)).changed, 3);
  assert.equal(
    (await second.query("select count(*)::int as n from committed_sibling")).rows[0].n,
    3,
  );

  const timed = { ...scope, runId: "worker-timeout" };
  await snapshot(second, schema, timed, { mode: "queue" });
  await fromPg(observer).transaction(async (holder) => {
    await holder.query("select 1 from run where tenant_id = $1 and run_id = $2 for update", [
      timed.tenantId,
      timed.runId,
    ]);
    await assert.rejects(
      work(second, schema, timed, 0, { budget: { lockTimeoutMs: 100, statementTimeoutMs: 1000 } }),
      { code: "55P03" },
    );
  });
  assert.equal((await report(timed)).done, 0);
  assert.equal((await work(second, schema, timed, 0, { batchSize: 1 })).done, 1);

  const revoked = { tenantId: "west", runId: "revoked" };
  await snapshot(second, schema, revoked, { mode: "queue" });
  await observer.query("insert into subscriber (workspace, id) values ('west', 'later')");
  assert.equal((await work(second, schema, revoked, 0, { batchSize: 1 })).status, "more");
  await observer.query("update workspace_operator set can_tag = false where workspace = 'west'");
  assert.equal((await work(second, schema, revoked, 1)).code, "permission_revoked");
  const stopped = await report(revoked);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.changed, 1);
  assert.equal(stopped.remaining, 2);
  assert.deepEqual(
    (await items(revoked, { limit: 10 })).items.map(({ outcome }) => outcome),
    ["changed", null, null],
  );
  assert.equal(
    (await observer.query("select sum(writes)::int as n from subscriber where workspace = 'west'"))
      .rows[0].n,
    1,
  );

  const versionScope = { ...scope, runId: "changed-definition" };
  await snapshot(second, schema, versionScope, { mode: "queue" });
  assert.equal(
    (await work(second, schema, versionScope, 0, { version: "2" })).code,
    "action_unavailable",
  );
  assert.equal((await report(versionScope)).done, 0);

  const {
    rows: [server],
  } = await observer.query("select version() as version");
  console.log(
    JSON.stringify(
      {
        ...server,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        selected: size,
        batchSize,
        previewMs: Math.round(previewMs),
        executionMs: Math.round(executionMs),
        report: final,
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.allSettled([firstEnded ? Promise.resolve() : first.end(), second.end()]);
  await observer.query(`drop schema if exists "${schema}" cascade`);
  await observer.end();
}
