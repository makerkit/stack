import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createImportEngine, defineImport } from "@makerkit/imports";
import { describeFile, transferFile } from "@makerkit/files/browser";

import {
  first,
  migrate,
  partSize,
  poolForDemo,
  services,
  transaction,
  verifyUploads,
} from "./database.mjs";

const rowCount = 1600;
const schema = `files_import_${crypto.randomUUID().replaceAll("-", "")}`;
const pool = poolForDemo(schema);
let time = Date.now();
const { files } = services(pool, {
  clock: { now: () => new Date(time) },
  prefix: process.env.S3_PREFIX ?? schema,
  schema,
});
const client = files.forTenant(first.tenantId);
const actorId = first.actorId;
const run = { tenantId: first.tenantId, runId: crypto.randomUUID() };
const owner = `import:${run.runId}`;

function importEngine() {
  return createImportEngine({
    definition: defineImport({
      revision: "files-v1",
      entities: { customer: { externalKey: "id", columns: { label: "label" } } },
    }),
    database: {
      transaction: (work) => transaction(pool, work),
      query: async (tx, sql, parameters) => (await tx.query(sql, parameters)).rows,
    },
    host: {
      async authorize({ tx, run: key }) {
        const found = await tx.query(
          "SELECT 1 FROM import_source WHERE tenant_id = $1 AND id = $2",
          [key.tenantId, key.runId],
        );
        if (!found.rows.length || key.tenantId !== first.tenantId) throw new Error("Unknown run");
      },
      async lookup({ tx, tenantId, identity }) {
        const { rows } = await tx.query(
          "SELECT id, revision FROM imported_customer WHERE tenant_id = $1 AND id = $2",
          [tenantId, identity.key],
        );
        return rows[0] ?? null;
      },
      async inspect({ current }) {
        return { action: current ? "unchanged" : "create" };
      },
      async write({ tx, tenantId, identity, values }) {
        const { rows } = await tx.query(
          "INSERT INTO imported_customer VALUES ($1,$2,$3,$4) RETURNING id, revision",
          [tenantId, identity.key, values.label, "1"],
        );
        return rows[0];
      },
    },
  });
}

async function startImport(identity) {
  return transaction(pool, async (tx) => {
    const claimed = await client.inTransaction(tx).claim({ actorId, id: identity.id, owner });
    await tx.query("INSERT INTO import_source VALUES ($1,$2,$3,$4,'waiting')", [
      run.tenantId,
      run.runId,
      identity.id,
      claimed,
    ]);
  });
}

async function sourceReference() {
  const result = await pool.query(
    "SELECT file_id, identity FROM import_source WHERE tenant_id = $1 AND id = $2",
    [run.tenantId, run.runId],
  );
  return result.rows[0];
}

async function openSource() {
  const source = await sourceReference();
  return client.open({ actorId, id: source.file_id, owner, expected: source.identity });
}

async function workerBatch(engine, checkpoint) {
  const source = await openSource();
  // Imports persists staged records, so committing a batch only checks that
  // the immutable source remains available. It does not parse the CSV again.
  await source.body.cancel();
  return engine.runBatch({ run, checkpoint, size: 400 });
}

try {
  await migrate(pool, schema);
  const migration = await readFile(
    new URL(import.meta.resolve("@makerkit/imports/migration.sql")),
    "utf8",
  );
  if (
    !(await pool.query("SELECT to_regclass('makerkit_imports.runs') AS relation")).rows[0].relation
  ) {
    await pool.query(migration);
  }
  await pool.query(
    "CREATE TABLE imported_customer (tenant_id text, id text, label text, revision text, PRIMARY KEY (tenant_id, id))",
  );

  const entries = Array.from(
    { length: rowCount },
    (_, id) => `${id},Customer ${id},${"x".repeat(8192)}\n`,
  );
  const file = new File(["id,label,ignored\n", ...entries], "customers.csv", { type: "text/csv" });
  const declaration = await describeFile(file);
  const { id, partCount } = await client.start({
    actorId,
    requestKey: crypto.randomUUID(),
    declaration,
  });
  assert.equal(partCount, 3);
  const uploadClient = {
    resume: (input) => client.resume({ actorId, ...input }),
    signPart: (input) => client.signPart({ actorId, ...input }),
    complete: (input) => client.complete({ actorId, ...input }),
  };

  const firstPart = await uploadClient.signPart({ id, sha256: declaration.sha256, number: 1 });
  const put = await fetch(firstPart.url, {
    method: "PUT",
    headers: firstPart.headers,
    body: file.slice(0, partSize),
  });
  assert.equal(put.status, 200);
  await put.body?.cancel();
  assert.deepEqual(
    (await uploadClient.resume({ id, sha256: declaration.sha256 })).parts.map(
      (part) => part.number,
    ),
    [1],
  );

  const sent = [];
  const completion = await transferFile({
    file,
    declaration,
    id,
    client: {
      ...uploadClient,
      signPart(input) {
        sent.push(input.number);
        return uploadClient.signPart(input);
      },
    },
  });
  assert.deepEqual(sent, [2, 3]);
  assert.deepEqual(completion, { status: "verifying" });
  // The verification worker reads the object outside the request path.
  assert.equal((await verifyUploads(files))[0].status, "verified");
  const { identity } = await client.complete({ actorId, id });

  await startImport(identity);
  let worker = importEngine();
  const source = await openSource();
  assert.deepEqual(source.identity, identity);
  assert.deepEqual(
    await worker.stage(run, [{ file: source.name, entity: "customer", bytes: source.body }]),
    { rows: rowCount },
  );
  await worker.preview(run);
  let batch = await workerBatch(worker, 0);
  assert.equal(batch.checkpoint, 400);

  time += 3 * 60 * 60 * 1000;
  assert.deepEqual(await files.sweep(), { deleted: 0, failed: [] });
  worker = importEngine();
  const reopened = await openSource();
  assert.deepEqual(reopened.identity, identity);
  await reopened.body.cancel();

  await pool.query(
    "UPDATE import_source SET identity = jsonb_set(identity, '{etag}', '\"wrong\"') WHERE tenant_id = $1 AND id = $2",
    [run.tenantId, run.runId],
  );
  await assert.rejects(workerBatch(worker, 400), { code: "SOURCE_CHANGED" });
  await pool.query("UPDATE import_source SET identity = $3 WHERE tenant_id = $1 AND id = $2", [
    run.tenantId,
    run.runId,
    identity,
  ]);
  const savedCheckpoint = (await worker.report(run)).checkpoint;
  assert.equal(savedCheckpoint, 400);
  batch = await workerBatch(worker, 0);
  assert.equal(batch.checkpoint, savedCheckpoint);
  while (batch.status !== "complete") batch = await workerBatch(worker, batch.checkpoint);
  const report = await worker.report(run);
  assert.equal(report.source, rowCount);
  assert.equal(report.reconciles, true);
  assert.deepEqual(report.counts, {
    created: rowCount,
    updated: 0,
    unchanged: 0,
    rejected: 0,
    pending: 0,
  });
  assert.equal(
    (await pool.query("SELECT count(*)::int AS total FROM imported_customer")).rows[0].total,
    rowCount,
  );

  await transaction(pool, async (tx) => {
    await tx.query("UPDATE import_source SET phase = 'released' WHERE tenant_id = $1 AND id = $2", [
      run.tenantId,
      run.runId,
    ]);
    await client.inTransaction(tx).release({ actorId, id, owner, retainUntil: new Date(time) });
  });
  assert.deepEqual(await files.sweep(), { deleted: 1, failed: [] });
  console.log(
    JSON.stringify({
      uploadedBytes: file.size,
      reusedParts: [1],
      interruptedCheckpoint: 400,
      report,
      sourceDeletedAfterRelease: true,
    }),
  );
} finally {
  const importsExists = (
    await pool.query("SELECT to_regclass('makerkit_imports.runs') AS relation")
  ).rows[0].relation;
  if (importsExists)
    await pool.query("DELETE FROM makerkit_imports.runs WHERE tenant_id = $1 AND run_id = $2", [
      run.tenantId,
      run.runId,
    ]);
  await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await pool.end();
}
