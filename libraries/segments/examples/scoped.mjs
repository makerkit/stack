// Run from a built Stack checkout. This benchmark only creates session-local temporary tables.
// It measures public Views filters and a host projection over the latest Events SQL columns.
// It does not benchmark event ingestion, provider submission, or durable membership writes.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const pkg = (name) => createRequire(resolve("libraries", name, "package.json"));
const { Client } = pkg("events")("pg");
const { compileWhere, cursorPage } = pkg("views")("@makerkit/views/drizzle");
const { compileSegment } = pkg("segments")("@makerkit/segments");
const { sql, and, eq } = pkg("views")("drizzle-orm");
const { pgTable, text, integer, PgDialect } = pkg("views")("drizzle-orm/pg-core");
const connectionString = process.env.STACK_TEST_DATABASE_URL;
const target = new URL(connectionString);
if (
  target.hostname !== "127.0.0.1" ||
  target.pathname !== "/views" ||
  target.search ||
  target.protocol !== "postgresql:"
) {
  throw new Error(
    "Use an isolated local postgresql:// connection to 127.0.0.1 with database name views.",
  );
}
const full = process.argv.includes("--full");
if (full && process.env.STACK_LARGE_FIXTURES !== "1")
  throw new Error("Explicitly enable STACK_LARGE_FIXTURES=1 for a large local database.");
const people = full ? 1_000_000 : 50_000;
const events = full ? 10_000_000 : 200_000;
const iterations = full ? 3 : 7;
const tenantId = "north";
const db = new Client({ connectionString, application_name: "stack_scoped_bench" });
const now = new Date("2026-12-15T00:00:00Z");
const window = 30 * 86400000;
const contact = pgTable("bench_contacts", {
  tenant: text("tenant_id"),
  subject: text("subject_id"),
  tier: text("tier"),
  score: integer("score"),
  owner: integer("owner_id"),
});
const filter = compileWhere(
  {
    match: "all",
    rules: [
      { field: "tier", operator: "eq", values: ["paid"] },
      { field: "score", operator: "gte", values: ["60"] },
    ],
  },
  {
    now,
    limits: { cost: 4 },
    fields: {
      tier: { type: "select", values: ["paid", "trial"], column: contact.tier },
      score: { type: "number", column: contact.score },
    },
  },
);
function crm(after) {
  const page = cursorPage({
    scope: "north/user-4/paid/60",
    after,
    keys: [
      { column: contact.score, direction: "desc", value: (r) => r.score, accept: Number.isInteger },
    ],
    unique: {
      column: contact.subject,
      direction: "asc",
      value: (r) => r.subject_id,
      accept: (v) => typeof v === "string",
    },
  });
  const predicate = and(eq(contact.tenant, tenantId), eq(contact.owner, 4), filter, page.where);
  const statement = sql`select * from ${contact} where ${predicate} order by ${sql.join(page.orderBy, sql`,`)} limit 50`;
  const { sql: text, params } = new PgDialect().sqlToQuery(statement);
  return { query: () => db.query(text, params), next: page.next };
}
const membershipSql = `
  SELECT count(*)::int AS members FROM (
    SELECT a.subject_id FROM bench_activity a
    JOIN bench_subject s ON s.tenant_id=a.tenant_id AND s.subject_id=a.subject_id AND NOT s.erased
    WHERE a.tenant_id=$1 AND a.occurred_at>$2 AND a.occurred_at<=$3
      AND a.event_type IN ('opened','clicked')
    GROUP BY a.subject_id
    HAVING count(*) FILTER (WHERE a.event_type='opened')>=8
       AND count(*) FILTER (WHERE a.event_type='clicked')>=2
  ) matching`;
const grouped = () => db.query(membershipSql, [tenantId, new Date(+now - window), now]);
const activity = (type, threshold) => ({
  type,
  withinMs: window,
  measure: "count",
  operator: "gte",
  threshold,
});
const segment = compileSegment({
  tenantId,
  id: "engaged",
  revision: 1,
  dynamic: { activity: [activity("opened", "8"), activity("clicked", "2")] },
});
const results = { people, events, iterations };
async function measure(name, execute, check) {
  const durations = [];
  check((await execute()).rows);
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const { rows } = await execute();
    durations.push(Number((performance.now() - start).toFixed(2)));
    check(rows);
  }
  const sorted = [...durations].sort((a, b) => a - b);
  results[name] = { ms: durations, medianMs: sorted[Math.floor(iterations / 2)] };
}
await db.connect();
try {
  await db.query("BEGIN");
  await db.query(
    "SET LOCAL statement_timeout='120s'; SET LOCAL lock_timeout='3s'; SET LOCAL work_mem='32MB'",
  );
  const info = await db.query(
    "SELECT current_database() db, current_setting('server_version') version",
  );
  assert.equal(info.rows[0].db, "views");
  results.postgres = info.rows[0].version;
  const started = performance.now();
  await db.query(
    `CREATE TEMP TABLE bench_contacts ON COMMIT DROP AS
    SELECT (CASE WHEN i%5=0 THEN 'other' ELSE 'north' END) COLLATE "C" AS tenant_id,
      ('s'||i) COLLATE "C" AS subject_id, i%7 AS owner_id, (CASE WHEN i%3=0 THEN 'paid' ELSE 'trial' END) AS tier,
      i%101 AS score FROM generate_series(1,$1::int) i`,
    [people],
  );
  await db.query(
    "CREATE INDEX ON bench_contacts(tenant_id,owner_id,tier,score DESC NULLS LAST,subject_id);ANALYZE bench_contacts",
  );
  const checkedRows = (rows) => {
    assert.equal(rows.length, 50);
    for (const row of rows)
      assert.ok(
        row.tenant_id === tenantId && row.owner_id === 4 && row.score >= 60 && row.tier === "paid",
      );
  };
  const first = crm();
  await measure("crmFirst", first.query, checkedRows);
  const initial = (await first.query()).rows;
  const second = crm(first.next(initial.at(-1)));
  await measure("crmNext", second.query, (rows) => {
    checkedRows(rows);
    assert.equal(new Set([...initial, ...rows].map((row) => row.subject_id)).size, 100);
  });
  // Current Events subject and activity projection columns, excluding retired subjects.
  // A quarter of the profiles have activity. Three quarters of their events are opens.
  await db.query(`CREATE TEMP TABLE bench_subject ON COMMIT DROP AS
    SELECT tenant_id,subject_id,subject_id='s4' AS erased FROM bench_contacts`);
  await db.query(
    `CREATE UNIQUE INDEX ON bench_subject(tenant_id,subject_id);ANALYZE bench_subject`,
  );
  await db.query(
    `CREATE TEMP TABLE bench_activity ON COMMIT DROP AS
    SELECT (CASE WHEN subject%5=0 THEN 'other' ELSE 'north' END) COLLATE "C" AS tenant_id,
      ('s'||subject) COLLATE "C" AS subject_id, (CASE WHEN issue%4=0 THEN 'clicked' ELSE 'opened' END) COLLATE "C" AS event_type,
      $3::timestamptz - issue*interval '1 hour' AS occurred_at
    FROM (SELECT (i%($1::int/4)+1)*4 AS subject,i/($1::int/4) AS issue FROM generate_series(0,$2::int-1) i) t`,
    [people, events, now],
  );
  await db.query("ANALYZE bench_activity");
  const sample = await db.query(
    "SELECT event_type,occurred_at FROM bench_activity WHERE tenant_id=$1 AND subject_id='s8'",
    [tenantId],
  );
  const sampleMember = segment.evaluate(
    {
      tenantId,
      subjectId: "s8",
      record: {},
      events: sample.rows.map((r, i) => ({
        tenantId,
        subjectId: "s8",
        source: "synthetic",
        eventId: String(i),
        type: r.event_type,
        occurredAt: r.occurred_at,
        ingestedAt: now,
        revision: 1,
        version: 1,
        mode: "backfill",
        data: {},
      })),
    },
    now,
  );
  assert.equal(sampleMember.member, true);
  const expected = people / 4 - people / 20 - 1;
  await measure("engagementSql", grouped, (rows) => assert.equal(rows[0].members, expected));
  results.members = expected;
  const disk = await db.query(
    "SELECT sum(pg_total_relation_size(oid))::bigint bytes FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relkind='r'",
  );
  results.fixtureBytes = Number(disk.rows[0].bytes);
  results.elapsedMs = Math.round(performance.now() - started);
  console.log(JSON.stringify(results, null, 2));
} finally {
  await db.query("ROLLBACK");
  await db.end();
}
