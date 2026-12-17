// SEO crawl example: admit a crawl budget, enqueue the job in the same transaction, crawl,
// then settle the measured pages or release an abandoned crawl. Runs against PostgreSQL from
// STACK_TEST_DATABASE_URL in a uniquely named schema that it drops afterwards.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createLimits, isLimitsError, windows } from "@makerkit/limits";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { migrations, postgresLimitsStore } from "@makerkit/limits/postgres";

const pool = new pg.Pool({
  connectionString: process.env.STACK_TEST_DATABASE_URL,
  max: 4,
  statement_timeout: 5000,
});
const executor = fromPg(pool);
const schema = `limits_demo_${randomUUID().replaceAll("-", "")}`;
const day = 86_400_000;

let now = new Date("2026-11-16T23:59:50Z");
let cap = 10;
const limits = createLimits({
  // One allowance source drives both what the settings page shows and what the meter enforces.
  allowances: () => [
    { source: "SEO Pro plan", limits: { pages: cap } },
    { source: "configuration", limits: { pages: 2 } },
  ],
  store: postgresLimitsStore(executor, { schema }),
  meters: { pages: { window: windows.fixed(day) } },
  clock: { now: () => now },
});

const tenant = limits.forTenant("seo-tenant");
const pages = tenant.meter("pages");
const reserve = (key, quantity) => pages.reserve({ key, quantity, holdMs: day });
const settle = (key, quantity) => pages.settle({ key, quantity });
const refusal = (code) => (error) => isLimitsError(error, code);

try {
  await migrate({ executor, migrations, schema });
  await pool.query(
    `CREATE TABLE "${schema}".crawl_job (tenant text NOT NULL, id text NOT NULL,
       status text NOT NULL DEFAULT 'queued', PRIMARY KEY (tenant, id))`,
  );

  assert.deepEqual(await tenant.allowance("pages"), { cap: 10, source: "SEO Pro plan" });

  // A failed enqueue rolls the admission back with it.
  await assert.rejects(
    executor.transaction(async (tx) => {
      const admission = await limits
        .inTransaction(tx)
        .forTenant("seo-tenant")
        .meter("pages")
        .reserve({ key: "rolled-back", quantity: 10, holdMs: day });
      assert.equal(admission.status, "held");
      await tx.query(`INSERT INTO "${schema}".crawl_job (tenant, id) VALUES ($1, $2)`, [
        "seo-tenant",
        "rolled-back",
      ]);
      throw new Error("abort crawl dispatch");
    }),
    /abort crawl dispatch/,
  );
  assert.equal((await pages.availability()).used, 0);
  await assert.rejects(settle("rolled-back", 1), refusal("NOT_FOUND"));
  assert.equal((await pool.query(`SELECT * FROM "${schema}".crawl_job`)).rowCount, 0);

  // Two independent transactions: the second waits on the meter lock, then sees the first hold.
  const locked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const contender = Promise.withResolvers();
  const firstRun = executor.transaction(async (tx) => {
    const result = await limits
      .inTransaction(tx)
      .forTenant("seo-tenant")
      .meter("pages")
      .reserve({ key: "crawl-a", quantity: 10, holdMs: day });
    locked.resolve();
    await release.promise;
    return result;
  });
  const secondRun = executor.transaction(async (tx) => {
    const { rows } = await tx.query("SELECT pg_backend_pid() AS pid", []);
    contender.resolve(rows[0].pid);
    await locked.promise;
    return limits
      .inTransaction(tx)
      .forTenant("seo-tenant")
      .meter("pages")
      .reserve({ key: "crawl-b", quantity: 10, holdMs: day })
      .catch((error) => error);
  });
  try {
    const pid = await contender.promise;
    await locked.promise;
    for (;;) {
      const { rows } = await pool.query("SELECT wait_event FROM pg_stat_activity WHERE pid = $1", [
        pid,
      ]);
      if (rows[0]?.wait_event === "advisory") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    release.resolve();
  }
  const [first, second] = await Promise.all([firstRun, secondRun]);
  assert.deepEqual(first, { status: "held", key: "crawl-a" });
  assert.ok(isLimitsError(second, "LIMIT_REACHED"));
  assert.deepEqual(await reserve("crawl-a", 10), {
    status: "duplicate",
    key: "crawl-a",
    state: "held",
  });
  await assert.rejects(reserve("crawl-a", 9), refusal("KEY_CONFLICT"));

  // Request keys are scoped per tenant.
  const other = limits.forTenant("another-tenant").meter("pages");
  assert.equal((await other.reserve({ key: "crawl-a", quantity: 10, holdMs: day })).status, "held");

  cap = 8;
  assert.deepEqual(await tenant.allowance("pages"), { cap: 8, source: "SEO Pro plan" });
  assert.equal((await pages.availability()).left, 0);
  await assert.rejects(reserve("lowered-cap", 1), refusal("LIMIT_REACHED"));
  assert.deepEqual(await settle("crawl-a", 3), { status: "settled" });
  assert.deepEqual(await settle("crawl-a", 3), { status: "already_settled", late: false });
  await assert.rejects(settle("crawl-a", 2), refusal("KEY_CONFLICT"));
  assert.equal((await pages.availability()).left, 5);

  assert.equal((await reserve("cancelled-crawl", 5)).status, "held");
  assert.deepEqual(await pages.release({ key: "cancelled-crawl" }), { status: "released" });
  assert.equal((await pages.availability()).left, 5);
  assert.equal((await reserve("cancelled-crawl", 5)).state, "released");

  // Settlement and release race; exactly one wins and the other reports it.
  assert.equal((await reserve("finish-or-cancel", 5)).status, "held");
  const [settled, released] = await Promise.all([
    settle("finish-or-cancel", 1),
    pages.release({ key: "finish-or-cancel" }),
  ]);
  if (settled.status === "settled") {
    assert.deepEqual(released, { status: "already_settled" });
    assert.equal((await pages.availability()).used, 4);
  } else {
    assert.deepEqual(settled, { status: "already_released" });
    assert.deepEqual(released, { status: "released" });
    assert.equal((await pages.availability()).used, 3);
  }

  // Usage reported after the hold lapsed is still recorded, flagged late.
  const before = (await pages.availability()).used;
  assert.equal((await pages.reserve({ key: "expires", quantity: 1, holdMs: 500 })).status, "held");
  now = new Date(now.getTime() + 500);
  assert.equal((await reserve("expires", 1)).state, "expired");
  assert.deepEqual(await settle("expires", 1), { status: "expired", recorded: true });
  assert.equal((await pages.availability()).used, before + 1);

  // A live hold settles into its original window, even after the window rolled over.
  assert.equal((await reserve("overnight", 2)).status, "held");
  const previous = now;
  now = new Date("2026-11-17T00:01:00Z");
  assert.equal((await pages.availability()).used, 0);
  assert.deepEqual(await settle("overnight", 7), { status: "settled" });
  assert.equal((await pages.availability()).used, 0);
  now = previous;
  assert.ok((await pages.availability()).used > cap);
  await assert.rejects(reserve("over-cap", 1), refusal("LIMIT_REACHED"));

  now = new Date("2026-11-17T00:01:00Z");
  const charge = { key: "known-cost-crawl", quantity: 2 };
  assert.deepEqual(await pages.record(charge), { status: "settled", key: charge.key });
  assert.deepEqual(await pages.record(charge), {
    status: "duplicate",
    key: charge.key,
    state: "settled",
  });
  assert.equal((await pages.availability()).used, 2);

  // Two operations on one joined transaction run one after the other.
  const parallel = await executor.transaction((tx) => {
    const joined = limits.inTransaction(tx).forTenant("joined-tenant").meter("pages");
    return Promise.allSettled([
      joined.reserve({ key: "a", quantity: 8, holdMs: day }),
      joined.reserve({ key: "b", quantity: 8, holdMs: day }),
    ]);
  });
  assert.equal(parallel.filter(({ status }) => status === "fulfilled").length, 1);

  const site = new Map([
    ["/", '<title>Home</title><a href="/guides">Guides</a><a href="/pricing">Pricing</a>'],
    ["/guides", '<title>Guides</title><a href="/">Home</a><a href="/missing">Missing</a>'],
    ["/pricing", "<title>Pricing</title>"],
  ]);

  function crawl(start, budget) {
    const pending = new Set([start]);
    const visited = new Set();
    const results = [];
    for (const path of pending) {
      if (visited.size === budget) break;
      visited.add(path);
      const page = site.get(path);
      if (!page) continue;
      results.push({ path, title: page.match(/<title>(.*?)<\/title>/)?.[1] });
      for (const [, linked] of page.matchAll(/href="(\/[^"]*)"/g)) {
        if (!visited.has(linked)) pending.add(linked);
      }
    }
    return results;
  }

  const crawlTenant = "demo-job-tenant";

  /** Admits the budget and enqueues the job in one transaction; only a fresh hold enqueues. */
  function enqueueCrawl(key, quantity) {
    return executor.transaction(async (tx) => {
      const scoped = limits.inTransaction(tx).forTenant(crawlTenant);
      const result = await scoped.meter("pages").reserve({ key, quantity, holdMs: day });
      if (result.status === "held") {
        await tx.query(`INSERT INTO "${schema}".crawl_job (tenant, id) VALUES ($1, $2)`, [
          crawlTenant,
          key,
        ]);
      }
      return result;
    });
  }

  function finishCrawl(key, work) {
    return executor.transaction(async (tx) => {
      const result = await work(limits.inTransaction(tx).forTenant(crawlTenant).meter("pages"));
      // A late cancellation or completion must respect the decision the ledger already made.
      const released = result.status === "released" || result.status === "already_released";
      await tx.query(
        `UPDATE "${schema}".crawl_job SET status = $3
         WHERE tenant = $1 AND id = $2 AND status = 'queued'`,
        [crawlTenant, key, released ? "cancelled" : "done"],
      );
      return result;
    });
  }

  const crawlBudget = 5;
  assert.equal((await enqueueCrawl("crawl-start", crawlBudget)).status, "held");
  assert.equal((await enqueueCrawl("crawl-start", crawlBudget)).status, "duplicate");
  const report = crawl("/", crawlBudget);
  assert.deepEqual(
    report.map(({ title }) => title),
    ["Home", "Guides", "Pricing"],
  );
  assert.deepEqual(
    await finishCrawl("crawl-start", (meter) =>
      meter.settle({ key: "crawl-start", quantity: report.length }),
    ),
    { status: "settled" },
  );
  assert.equal((await enqueueCrawl("crawl-cancel", crawlBudget)).status, "held");
  assert.deepEqual(
    await finishCrawl("crawl-cancel", (meter) => meter.release({ key: "crawl-cancel" })),
    { status: "released" },
  );
  assert.equal(
    (await limits.forTenant(crawlTenant).meter("pages").availability()).used,
    report.length,
  );
  // Late deliveries must leave the first terminal decision intact in both tables.
  assert.deepEqual(
    await finishCrawl("crawl-start", (meter) => meter.release({ key: "crawl-start" })),
    { status: "already_settled" },
  );
  assert.deepEqual(
    await finishCrawl("crawl-cancel", (meter) =>
      meter.settle({ key: "crawl-cancel", quantity: 1 }),
    ),
    { status: "already_released" },
  );
  const crawlJobs = await pool.query(`SELECT status FROM "${schema}".crawl_job ORDER BY id`);
  assert.deepEqual(crawlJobs.rows, [{ status: "cancelled" }, { status: "done" }]);

  console.log("Packed SEO crawl demo passed (PostgreSQL, isolated tenant ledger and job queue).");
} finally {
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await pool.end();
  }
}
