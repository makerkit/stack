import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before } from "node:test";
import {
  createImports,
  isImportsError,
  type CsvSource,
  type ImportDefinition,
  type ImportHost,
  type ImportsClient,
} from "@makerkit/imports";
import { postgresImportsStore } from "@makerkit/imports/postgres";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import postgres from "postgres";
import { connect } from "./database.ts";
import { databaseTest as test, databaseUrl } from "./environment.ts";
import { demoHost } from "./host.ts";
import { dispatch, seedSupport, sources, support } from "./workflows.ts";

let database: Awaited<ReturnType<typeof connect>>;
before(async () => {
  if (databaseUrl) database = await connect(databaseUrl);
});
after(() => database?.close());

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function runKey() {
  return { tenantId: randomUUID(), runId: "example-run" };
}

function textFile(file: string, entity: string, text: string): CsvSource {
  return {
    file,
    entity,
    bytes: (async function* () {
      yield new TextEncoder().encode(text);
    })(),
  };
}

function host(
  run: { tenantId: string },
  beforeWrite?: Parameters<typeof demoHost>[0]["beforeWrite"],
) {
  return demoHost({
    tenantId: run.tenantId,
    table: database.records,
    ...(beforeWrite ? { beforeWrite } : {}),
  });
}

/** A client over `executor`, which defaults to the suite's pool. */
function client(
  run: { tenantId: string },
  definition: ImportDefinition,
  options: { host?: ImportHost; executor?: TransactionalSqlExecutor } = {},
) {
  const store = postgresImportsStore(options.executor ?? database.executor, {
    schema: database.schema,
  });
  return createImports({ store, definition, host: options.host ?? host(run) }).forTenant(
    run.tenantId,
    { actorId: "import-operator" },
  );
}

/** An executor whose transactions give up on a lock after 500 ms instead of waiting. */
function impatient(): TransactionalSqlExecutor {
  return {
    query: (sql, params) => database.executor.query(sql, params),
    transaction: (work) =>
      database.executor.transaction(async (tx) => {
        await tx.query("set local lock_timeout = '500ms'", []);
        return work(tx);
      }),
  };
}

/** An executor that reports every statement its transactions run. */
function observed(onStatement: (statement: string) => void): TransactionalSqlExecutor {
  const wrap = (tx: SqlExecutor): SqlExecutor => ({
    query(sql, params) {
      onStatement(sql);
      return tx.query(sql, params);
    },
    ...(tx.savepoint ? { savepoint: (work) => tx.savepoint!((inner) => work(wrap(inner))) } : {}),
  });
  return {
    query: (sql, params) => database.executor.query(sql, params),
    transaction: (work) => database.executor.transaction((tx) => work(wrap(tx))),
  };
}

async function finish(imports: ImportsClient, runId: string, size = 2) {
  let { checkpoint } = await imports.report(runId);
  for (;;) {
    const next = await imports.runBatch({ runId, checkpoint, size });
    if (next.status === "complete") return imports.report(runId);
    assert.equal(next.status, "running");
    checkpoint = next.checkpoint;
  }
}

async function records(tenantId: string) {
  const result = await database.pool.query<{ count: number }>(
    `select count(*)::int from ${database.records} where tenant_id = $1`,
    [tenantId],
  );
  return result.rows[0]?.count;
}

async function lockRun(
  holder: { query: (sql: string, values: unknown[]) => Promise<unknown> },
  run: ReturnType<typeof runKey>,
) {
  await holder.query(
    `select 1 from "${database.schema}".runs where (tenant_id, run_id) = ($1, $2) for update`,
    [run.tenantId, run.runId],
  );
}

void test("postgres.js round-trips staged inputs, plans and completed receipts", async () => {
  const sql = postgres(databaseUrl!);
  try {
    const executor = fromPostgresJs(sql);
    const run = runKey();
    const imports = client(run, support, { executor });
    await executor.transaction(async (tx) => {
      const bound = imports.inTransaction(tx);
      await bound.stage(run.runId, [
        textFile("customer.csv", "customer", "Requester ID,Name\nC1,Ada\n"),
      ]);
      await bound.preview(run.runId);
      await bound.runBatch({ runId: run.runId, checkpoint: 0, size: 1 });
    });
    const receipt = await imports.row({ runId: run.runId, file: "customer.csv", row: 2 });
    assert.equal(receipt?.preview?.action, "create");
    assert.equal(receipt?.result.outcome, "created");
    assert.equal(await records(run.tenantId), 1);
  } finally {
    await sql.end();
  }
});

void test("repairing old postgres.js plans and receipts is repeatable and preserves progress", async () => {
  const run = runKey();
  const imports = client(run, support);
  const batch = { runId: run.runId, checkpoint: 0, size: 1 };
  await imports.stage(run.runId, [
    textFile("customer.csv", "customer", "Requester ID,Name\nC1,Ada\nC2,Ben\n"),
  ]);
  await imports.preview(run.runId);
  await imports.runBatch(batch);
  const before = await imports.reportPage({ runId: run.runId });
  const table = `"${database.schema}".rows`;
  // Old mixed-driver runs could have a string result on a finished row or a string
  // plan on a pending row. Fresh staging with postgres.js failed before reaching either.
  await database.pool.query(
    `update ${table} set result = to_jsonb(result::text) where tenant_id = $1 and ordinal = 1`,
    [run.tenantId],
  );
  await database.pool.query(
    `update ${table} set plan = to_jsonb(plan::text) where tenant_id = $1 and ordinal = 2`,
    [run.tenantId],
  );
  const sql = await readFile(new URL("../docs/repair-postgres-js.sql", import.meta.url), "utf8");
  const repair = sql.replaceAll("imports.rows", table);
  // A malformed receipt must roll back the repair of the valid plan too.
  await database.pool.query(
    `update ${table} set result = to_jsonb('[]'::text) where tenant_id = $1 and ordinal = 2`,
    [run.tenantId],
  );
  await assert.rejects(database.pool.query(repair), /Unexpected Imports plan or result/);
  const pending = await database.pool.query(
    `select jsonb_typeof(plan) as kind from ${table} where tenant_id = $1 and ordinal = 2`,
    [run.tenantId],
  );
  assert.equal(pending.rows[0].kind, "string");
  await database.pool.query(
    `update ${table} set result = null where tenant_id = $1 and ordinal = 2`,
    [run.tenantId],
  );
  await database.pool.query(repair);
  await database.pool.query(repair);
  assert.deepEqual(await imports.reportPage({ runId: run.runId }), before);
  assert.equal((await imports.runBatch({ ...batch, checkpoint: 1 })).status, "complete");
  assert.equal(await records(run.tenantId), 2);
});

void test("a failed batch cannot roll back another client's success on the same session", async () => {
  const first = runKey();
  const second = runKey();
  const entered = barrier();
  const release = barrier();
  const failing = client(first, support, {
    host: host(first, async () => {
      entered.resolve();
      await release.promise;
      throw new Error("host write failed");
    }),
  });
  const other = client(second, support);
  const batch = { runId: first.runId, checkpoint: 0, size: 1 };
  for (const imports of [failing, other]) {
    await imports.stage(batch.runId, [
      textFile("customer.csv", "customer", "Requester ID,Name\nC1,Ada\n"),
    ]);
    await imports.preview(batch.runId);
  }
  await database.executor.transaction(async (tx) => {
    const pending = failing.inTransaction(tx).runBatch(batch);
    await Promise.race([entered.promise, pending.then(() => assert.fail("Expected a host write"))]);
    // A second client can hold a different wrapper for this same database session.
    const bound = other.inTransaction({ ...tx });
    try {
      await assert.rejects(bound.runBatch(batch), (error) =>
        isImportsError(error, "TRANSACTION_BUSY"),
      );
    } finally {
      release.resolve();
      assert.equal((await pending).status, "failed");
    }
    assert.equal((await bound.runBatch(batch)).status, "complete");
  });
  assert.equal((await failing.report(batch.runId)).checkpoint, 0);
  assert.equal((await other.report(batch.runId)).checkpoint, 1);
  assert.equal(await records(second.tenantId), 1);
});

void test("receipt snapshots remain readable while another connection holds the run lock", async () => {
  const run = runKey();
  const imports = client(run, dispatch);
  await imports.stage(run.runId, sources("dispatch"));
  await imports.preview(run.runId);
  const holder = await database.pool.connect();
  try {
    await holder.query("begin");
    await lockRun(holder, run);
    const reader = client(run, dispatch, { executor: impatient() });
    const report = await reader.reportPage({ runId: run.runId, limit: 2 });
    assert.equal(report.report.checkpoint, 0);
    assert.equal(report.report.counts.pending, 8);
    assert.deepEqual(
      report.items.map((row) => row.result.outcome),
      ["pending", "pending"],
    );
  } finally {
    await holder.query("rollback");
    holder.release();
  }
});

void test("a worker waiting for its run leaves other runs for the tenant available", async () => {
  const run = runKey();
  const sibling = { ...run, runId: "sibling-run" };
  const waiting = barrier();
  const imports = client(run, dispatch);
  const contending = client(run, dispatch, {
    executor: observed((statement) => {
      if (statement.includes("for update")) waiting.resolve();
    }),
  });
  await imports.stage(run.runId, sources("dispatch"));
  await imports.preview(run.runId);
  const siblingImports = client(sibling, dispatch, { executor: impatient() });
  await siblingImports.stage(sibling.runId, sources("dispatch"));
  await siblingImports.preview(sibling.runId);

  const holder = await database.pool.connect();
  let pending: ReturnType<typeof contending.runBatch> | undefined;
  try {
    await holder.query("begin");
    await lockRun(holder, run);
    pending = contending.runBatch({ runId: run.runId, checkpoint: 0, size: 1 });
    await waiting.promise;
    assert.deepEqual(
      await siblingImports.runBatch({ runId: sibling.runId, checkpoint: 0, size: 1 }),
      { status: "running", checkpoint: 1 },
    );
  } finally {
    await holder.query("rollback");
    holder.release();
    await pending;
  }
});

void test("raw receipt reconciliation detects drift without slowing progress polling", async () => {
  const run = runKey();
  const imports = client(run, dispatch);
  await imports.stage(run.runId, sources("dispatch"));
  assert.deepEqual(await imports.reconcile(run.runId), { status: "reconciled" });
  await imports.preview(run.runId);
  await imports.runBatch({ runId: run.runId, checkpoint: 0, size: 2 });
  assert.deepEqual(await imports.reconcile(run.runId), { status: "reconciled" });
  await database.pool.query(
    `update "${database.schema}".rows set result = '{"outcome":"updated"}'::jsonb
     where tenant_id = $1 and run_id = $2 and ordinal = 1`,
    [run.tenantId, run.runId],
  );
  assert.equal((await imports.report(run.runId)).reconciles, true);
  assert.deepEqual(await imports.reconcile(run.runId), { status: "drifted" });
});

void test("rejects oversized source identities before indexing them", async () => {
  const run = runKey();
  const imports = client(run, dispatch);
  await assert.rejects(
    imports.stage(run.runId, [textFile("🎯".repeat(128), "customer", "Customer,Company\n")]),
    (error) =>
      isImportsError(error, "INVALID_INPUT") &&
      error.details["path"] === "sources[0].file" &&
      error.details["reason"] === "too_long",
  );
});

void test("dispatch resumes from the last committed batch and replay keeps the original result", async () => {
  const run = runKey();
  const imports = client(run, dispatch);
  const { runId } = run;
  await imports.stage(runId, sources("dispatch"));
  assert.deepEqual(await imports.preview(runId), {
    create: 8,
    update: 0,
    unchanged: 0,
    rejected: 0,
  });
  assert.equal(await records(run.tenantId), 0);
  await imports.runBatch({ runId, checkpoint: 0, size: 2 });
  await imports.runBatch({ runId, checkpoint: 2, size: 2 });
  assert.equal(await records(run.tenantId), 4);
  const snapshot = await imports.reportPage({ runId, limit: 8 });
  assert.equal(snapshot.report.counts.pending, 4);
  assert.equal(snapshot.items.filter((row) => row.result.outcome === "pending").length, 4);
  const firstFour = await imports.rows({ runId, limit: 4 });
  const next = await imports.reportPage({ runId, cursor: firstFour.nextCursor, limit: 2 });
  assert.equal(next.report.checkpoint, 4);
  assert.deepEqual(
    next.items.map((row) => row.ordinal),
    [5, 6],
  );

  const statements: string[] = [];
  const reader = client(run, dispatch, { executor: observed((sql) => statements.push(sql)) });
  const unchanged = await reader.reportPage({
    runId,
    cursor: firstFour.nextCursor,
    limit: 2,
    ifReportVersion: snapshot.version,
  });
  assert.equal(unchanged.report, null);
  assert.equal(unchanged.version, snapshot.version);
  assert.deepEqual(unchanged.items, next.items);
  assert.ok(statements.every((statement) => !statement.includes("group by")));
  const resumed = client(run, dispatch);
  const report = await finish(resumed, runId);
  const refreshed = await reader.reportPage({ runId, limit: 1, ifReportVersion: snapshot.version });
  assert.deepEqual(refreshed.report, report);
  assert.notEqual(refreshed.version, snapshot.version);
  assert.deepEqual(report.counts, {
    created: 8,
    updated: 0,
    rejected: 0,
    unchanged: 0,
    pending: 0,
  });
  assert.equal(report.source, 8);
  assert.deepEqual(await resumed.runBatch({ runId, checkpoint: 0, size: 2 }), {
    status: "complete",
    checkpoint: 8,
  });
  assert.deepEqual(await resumed.report(runId), report);
  assert.equal(await records(run.tenantId), 8);

  const replay = "fresh-preview";
  await imports.stage(replay, sources("dispatch"));
  assert.equal((await imports.preview(replay)).unchanged, 8);
  assert.equal((await finish(imports, replay)).counts.unchanged, 8);
  assert.equal(await records(run.tenantId), 8);
});

void test("support reports updates, unchanged rows and the requester present only in another tenant", async () => {
  const run = runKey();
  await seedSupport(database.pool, database.records, run.tenantId);
  const imports = client(run, support);
  await imports.stage(run.runId, sources("support"));
  assert.deepEqual(await imports.preview(run.runId), {
    create: 2,
    update: 1,
    unchanged: 1,
    rejected: 1,
  });
  const report = await finish(imports, run.runId);
  assert.deepEqual(report.counts, {
    created: 2,
    updated: 1,
    unchanged: 1,
    rejected: 1,
    pending: 0,
  });
  assert.equal(report.source, 5);
  const row = await imports.row({ runId: run.runId, file: "ticket.csv", row: 4 });
  assert.deepEqual(row?.result, {
    outcome: "rejected",
    diagnostic: { code: "UNRESOLVED_LINK", field: "parent" },
  });
  const otherTenant = client({ tenantId: `${run.tenantId}-other` }, support, {
    host: host(run),
  });
  // The host denies the other tenant; the run reads as missing, with the reason on the cause.
  await assert.rejects(otherTenant.report(run.runId), (error: unknown) => {
    assert.ok(isImportsError(error, "RUN_NOT_FOUND"));
    assert.ok(isImportsError(error.cause, "FORBIDDEN"));
    assert.deepEqual(error.cause.details, { operation: "read", reason: "unknown_tenant" });
    return true;
  });
  assert.equal(await records(run.tenantId), 4);
});

void test("tenants sharing a run ID see only their own rows, even when the host allows both", async () => {
  // Authorization is not isolation. Both tenants stage the same run ID with different rows, so
  // every row query must apply its own tenant predicate; a run ID only one tenant had would be
  // refused by the run lookup before any row query ran.
  const runId = `shared-${randomUUID()}`;
  const tenants = [
    { tenantId: randomUUID(), file: "a.csv", text: "Requester ID,Name\nA1,Ada\n", rows: 1 },
    { tenantId: randomUUID(), file: "b.csv", text: "Requester ID,Name\nB1,Bo\nB2,Cy\n", rows: 2 },
  ];
  for (const tenant of tenants) {
    await client(tenant, support).stage(runId, [textFile(tenant.file, "customer", tenant.text)]);
  }
  for (const [index, tenant] of tenants.entries()) {
    const other = tenants[1 - index]!;
    const imports = client(tenant, support);
    assert.deepEqual(await imports.preview(runId), {
      create: tenant.rows,
      update: 0,
      unchanged: 0,
      rejected: 0,
    });
    const files = (await imports.rows({ runId })).items.map((row) => row.source.file);
    assert.deepEqual(files, Array(tenant.rows).fill(tenant.file));
    const page = await imports.reportPage({ runId });
    assert.deepEqual(
      page.items.map((row) => row.source.file),
      Array(tenant.rows).fill(tenant.file),
    );
    assert.equal((await imports.report(runId)).source, tenant.rows);
    assert.notEqual(await imports.row({ runId, file: tenant.file, row: 2 }), null);
    assert.equal(await imports.row({ runId, file: other.file, row: 2 }), null);
    assert.deepEqual(await imports.reconcile(runId), { status: "reconciled" });
  }
  // Applying one tenant's run leaves the other's untouched.
  const first = tenants[0]!;
  const report = await finish(client(first, support), runId);
  assert.equal(report.counts.created, 1);
  const second = await client(tenants[1]!, support).report(runId);
  assert.equal(second.status, "ready");
  assert.equal(second.counts.pending, 2);
});

void test("all copies of a duplicate across files are rejected, including their dependent row", async () => {
  const run = runKey();
  const imports = client(run, support);
  await imports.stage(run.runId, [
    textFile("a.csv", "customer", "Requester ID,Name\nC1,A\n"),
    textFile("b.csv", "customer", "Requester ID,Name\nC1,B\n"),
    textFile("tickets.csv", "ticket", "Ticket ID,Subject,Requester ID\nT1,Test,C1\n"),
  ]);
  assert.equal((await imports.preview(run.runId)).rejected, 3);
  assert.equal((await finish(imports, run.runId, 1)).counts.rejected, 3);
  assert.equal(await records(run.tenantId), 0);
  const { items } = await imports.rows({ runId: run.runId, limit: 3 });
  assert.deepEqual(
    items.map(({ result }) => "diagnostic" in result && result.diagnostic.code),
    ["DUPLICATE_EXTERNAL_KEY", "DUPLICATE_EXTERNAL_KEY", "PARENT_REJECTED"],
  );
});

void test("a later batch rolls back previous writes in that batch and identifies the first uncommitted row that failed", async () => {
  const run = runKey();
  const imports = client(run, dispatch, {
    host: host(run, async ({ identity, tx }) => {
      if (identity.key === "S2") await tx.query("select 1 / 0", []);
    }),
  });
  await imports.stage(run.runId, sources("dispatch"));
  await imports.preview(run.runId);
  await imports.runBatch({ runId: run.runId, checkpoint: 0, size: 2 });
  const failed = await imports.runBatch({ runId: run.runId, checkpoint: 2, size: 2 });
  assert.deepEqual(failed, {
    status: "failed",
    checkpoint: 2,
    diagnostic: { code: "BATCH_ROLLED_BACK", source: { file: "site.csv", row: 3 } },
  });
  const report = await imports.report(run.runId);
  assert.equal(report.checkpoint, 2);
  assert.equal(report.counts.pending, 6);
  assert.deepEqual(report.diagnostic?.source, { file: "site.csv", row: 3 });
  assert.equal(await records(run.tenantId), 2);
  const resumed = client(run, dispatch);
  assert.equal((await finish(resumed, run.runId)).counts.created, 8);
});

void test("a terminated database session preserves the previous checkpoint and can be replayed", async () => {
  const run = runKey();
  const worker = client(run, dispatch, {
    host: host(run, async ({ identity, tx }) => {
      if (identity.key !== "S2") return;
      const { rows } = await tx.query<{ pid: number }>("select pg_backend_pid() as pid", []);
      // The timeout makes the call wait until the backend has exited.
      const terminated = await database.pool.query<{ stopped: boolean }>(
        "select pg_terminate_backend($1, 5000) as stopped",
        [rows[0]!.pid],
      );
      assert.equal(terminated.rows[0]?.stopped, true);
    }),
  });
  await worker.stage(run.runId, sources("dispatch"));
  await worker.preview(run.runId);
  assert.deepEqual(await worker.runBatch({ runId: run.runId, checkpoint: 0, size: 2 }), {
    status: "running",
    checkpoint: 2,
  });
  await assert.rejects(worker.runBatch({ runId: run.runId, checkpoint: 2, size: 2 }));

  const replacement = client(run, dispatch);
  const snapshot = await replacement.reportPage({ runId: run.runId, limit: 8 });
  assert.equal(snapshot.report.checkpoint, 2);
  assert.equal(snapshot.report.counts.pending, 6);
  assert.equal(await records(run.tenantId), 2);
  assert.equal((await finish(replacement, run.runId)).counts.created, 8);
  assert.deepEqual(await replacement.runBatch({ runId: run.runId, checkpoint: 2, size: 2 }), {
    status: "complete",
    checkpoint: 8,
  });
  assert.equal(await records(run.tenantId), 8);
});

void test("concurrent workers holding independent connections process the same checkpoint once", async () => {
  const run = runKey();
  const entered = barrier();
  const release = barrier();
  const competing = barrier();
  const first = client(run, support, {
    host: host(run, async () => {
      entered.resolve();
      await release.promise;
    }),
  });
  const base = host(run);
  const second = client(run, support, {
    host: {
      ...base,
      async authorize(input) {
        const decision = await base.authorize(input);
        if (input.operation === "commit") competing.resolve();
        return decision;
      },
    },
  });
  await first.stage(run.runId, sources("support"));
  await first.preview(run.runId);
  const winner = first.runBatch({ runId: run.runId, checkpoint: 0, size: 1 });
  await entered.promise;
  const duplicate = second.runBatch({ runId: run.runId, checkpoint: 0, size: 1 });
  await competing.promise;
  release.resolve();
  assert.deepEqual(await winner, { status: "running", checkpoint: 1 });
  assert.deepEqual(await duplicate, { status: "stale", current: 1 });
  assert.equal((await second.report(run.runId)).attempts, 1);
  assert.equal(await records(run.tenantId), 1);
  assert.equal((await finish(second, run.runId)).source, 5);
});

void test("a changed definition, changed target and dependent link are refused without overwriting", async () => {
  const run = runKey();
  await seedSupport(database.pool, database.records, run.tenantId);
  const imports = client(run, support);
  await imports.stage(run.runId, sources("support"));
  await imports.preview(run.runId);
  const other = client(run, { ...support, revision: "v2" });
  await assert.rejects(other.runBatch({ runId: run.runId, checkpoint: 0, size: 1 }), (error) =>
    isImportsError(error, "DEFINITION_CHANGED"),
  );
  await database.pool.query(
    `update ${database.records} set label = 'Manual change', revision = revision + 1
     where tenant_id = $1 and external_key = 'C1'`,
    [run.tenantId],
  );
  const report = await finish(imports, run.runId);
  assert.equal(report.counts.rejected, 3);
  assert.equal(
    (await imports.row({ runId: run.runId, file: "customer.csv", row: 2 }))?.result.outcome,
    "rejected",
  );
  const row = await imports.row({ runId: run.runId, file: "ticket.csv", row: 2 });
  assert.deepEqual(row?.result, {
    outcome: "rejected",
    diagnostic: { code: "PARENT_REJECTED", field: "parent" },
  });
  const { rows } = await database.pool.query<{ label: string }>(
    `select label from ${database.records} where tenant_id = $1 and external_key = 'C1'`,
    [run.tenantId],
  );
  assert.equal(rows[0]?.label, "Manual change");
});

void test("a parent changed after its checkpoint cannot silently receive a child", async () => {
  const run = runKey();
  const imports = client(run, dispatch);
  await imports.stage(run.runId, sources("dispatch"));
  await imports.preview(run.runId);
  await imports.runBatch({ runId: run.runId, checkpoint: 0, size: 2 });
  await database.pool.query(
    `update ${database.records} set revision = revision + 1 where tenant_id = $1 and external_key = 'C1'`,
    [run.tenantId],
  );
  const report = await finish(imports, run.runId);
  assert.equal(report.counts.rejected, 3);
  const site = await imports.row({ runId: run.runId, file: "site.csv", row: 2 });
  assert.deepEqual(site?.result, {
    outcome: "rejected",
    diagnostic: { code: "PARENT_CHANGED", field: "parent" },
  });
});

void test("streams a large linked dataset and reconciles it in bounded pages", async () => {
  const visitCount = Number(process.env.IMPORTS_TEST_VISITS ?? "1001");
  assert.ok(Number.isSafeInteger(visitCount) && visitCount >= 1001);
  const run = runKey();
  const imports = client(run, dispatch);
  const visits: CsvSource = {
    file: "visit.csv",
    entity: "visit",
    bytes: (async function* () {
      const encoder = new TextEncoder();
      yield encoder.encode("Visit,Appointment,Site\r\n");
      for (let index = 1; index <= visitCount; index++) {
        yield encoder.encode(`V${index},"Visit ${index}",S1\r\n`);
      }
    })(),
  };
  await imports.stage(run.runId, [
    ...sources("dispatch").filter((file) => file.entity !== "visit"),
    visits,
  ]);
  assert.equal((await imports.preview(run.runId)).create, visitCount + 4);
  const report = await finish(imports, run.runId, 100);
  assert.equal(report.counts.created, report.source);
  assert.equal(report.source, visitCount + 4);
  let cursor: string | null = null;
  let pages = 0;
  let rows = 0;
  do {
    const page = await imports.rows({ runId: run.runId, cursor, limit: 1000 });
    rows += page.items.length;
    cursor = page.nextCursor;
    pages++;
  } while (cursor);
  assert.equal(rows, visitCount + 4);
  assert.equal(pages, Math.ceil((visitCount + 4) / 1000));
});

void test("an existing parentless child is updated to link to a newly staged parent", async () => {
  const run = runKey();
  await database.pool.query(
    `insert into ${database.records} (tenant_id, entity, external_key, label)
     values ($1, 'ticket', 'T1', 'Reset request')`,
    [run.tenantId],
  );
  const imports = client(run, support);
  await imports.stage(run.runId, sources("support"));
  assert.equal((await imports.preview(run.runId)).update, 1);
  const report = await finish(imports, run.runId);
  assert.equal(report.counts.updated, 1);
  assert.equal(report.reconciles, true);
});

void test("restaging the same run cannot replace the approved source", async () => {
  const run = runKey();
  const imports = client(run, support);
  await imports.stage(run.runId, [
    textFile("one.csv", "customer", "Requester ID,Name\nC1,Approved\n"),
  ]);
  await imports.preview(run.runId);
  await assert.rejects(
    imports.stage(run.runId, [textFile("one.csv", "customer", "Requester ID,Name\nC2,New file\n")]),
    (error) => isImportsError(error, "RUN_EXISTS"),
  );
  assert.equal((await finish(imports, run.runId)).reconciles, true);
  const { rows } = await database.pool.query<{ external_key: string }>(
    `select external_key from ${database.records} where tenant_id = $1`,
    [run.tenantId],
  );
  assert.deepEqual(rows, [{ external_key: "C1" }]);
});

void test("distinct approved runs racing to create the same tenant key write it once", async () => {
  const firstRun = runKey();
  const secondRun = { ...firstRun, runId: "another-run" };
  const entered = barrier();
  const release = barrier();
  const competing = barrier();
  const base = host(firstRun);
  const first = client(firstRun, support, {
    host: host(firstRun, async () => {
      entered.resolve();
      await release.promise;
    }),
  });
  const second = client(secondRun, support, {
    host: {
      ...base,
      async authorize(input) {
        const decision = await base.authorize(input);
        if (input.operation === "commit") competing.resolve();
        return decision;
      },
    },
  });
  const source = () => [textFile("one.csv", "customer", "Requester ID,Name\nC1,Synthetic\n")];
  await first.stage(firstRun.runId, source());
  await second.stage(secondRun.runId, source());
  assert.equal((await first.preview(firstRun.runId)).create, 1);
  assert.equal((await second.preview(secondRun.runId)).create, 1);

  const winner = first.runBatch({ runId: firstRun.runId, checkpoint: 0, size: 1 });
  await entered.promise;
  const loser = second.runBatch({ runId: secondRun.runId, checkpoint: 0, size: 1 });
  await competing.promise;
  release.resolve();
  await Promise.all([winner, loser]);

  assert.equal(await records(firstRun.tenantId), 1);
  const row = await second.row({ runId: secondRun.runId, file: "one.csv", row: 2 });
  assert.deepEqual(row?.result, { outcome: "rejected", diagnostic: { code: "TARGET_CHANGED" } });
  assert.equal((await second.report(secondRun.runId)).reconciles, true);
});

void test("runBatch refuses to run below READ COMMITTED", async () => {
  const run = runKey();
  const imports = client(run, support, {
    executor: {
      query: (sql, params) => database.executor.query(sql, params),
      transaction: (work) =>
        database.executor.transaction(async (tx) => {
          await tx.query("set transaction isolation level repeatable read", []);
          return work(tx);
        }),
    },
  });
  await imports.stage(run.runId, sources("support"));
  await imports.preview(run.runId);
  await assert.rejects(imports.runBatch({ runId: run.runId, checkpoint: 0, size: 1 }), {
    code: "UNSUPPORTED_ISOLATION",
  });
});
