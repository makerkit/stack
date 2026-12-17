import {
  AcceptanceRefused,
  createCollectorCapacityPolicy,
  createForms,
  defineForm,
  validateDefinition,
  validateFinalAnswers,
} from "@makerkit/forms";
import type { PublishedRef, Receipt } from "@makerkit/forms";
import { formsMigrations } from "@makerkit/forms-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { expect, it } from "vite-plus/test";
import { drizzleFormsStore } from "../src/index.ts";
import { schema } from "./schema.ts";

const poolSize = 16;
const tenantId = "load-tenant";
const receiptSecret = "forms-load-only-receipt-secret-32-bytes";
const definition = defineForm({
  formatVersion: 1,
  fields: [{ id: "name", label: "Name", type: "text", required: true }],
});

async function withLoadDatabase(run: (pool: Pool) => Promise<void>) {
  const connectionString = process.env.STACK_TEST_DATABASE_URL;
  if (!connectionString)
    throw new Error("Set STACK_TEST_DATABASE_URL to a disposable empty PostgreSQL database.");

  const pool = new Pool({
    connectionString,
    max: poolSize,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
  });
  let installed = false;
  try {
    await migrate({ executor: fromPg(pool), migrations: formsMigrations("text"), schema });
    installed = true;
    await run(pool);
  } finally {
    try {
      if (installed) await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
}

// Keep CI ceilings loose enough for shared runners. Compare p95 on a stable host for tuning.
function checkBudget(label: string, p95: number, ceilingMs: number) {
  if (process.env.FORMS_CHECK_LOAD_BUDGETS === "1") {
    expect(p95, label).toBeLessThan(ceilingMs);
  }
}

async function measureBurst<Result>(
  label: string,
  ceilingMs: number,
  count: number,
  task: (index: number) => Promise<Result>,
): Promise<readonly Result[]> {
  const results: Result[] = [];
  const latencies: number[] = [];
  const started = performance.now();
  let next = 0;

  async function worker(): Promise<void> {
    while (next < count) {
      const index = next++;
      const began = performance.now();
      results[index] = await task(index);
      latencies[index] = performance.now() - began;
    }
  }

  const workers = await Promise.allSettled(Array.from({ length: poolSize }, () => worker()));
  for (const result of workers) {
    if (result.status === "rejected") throw result.reason;
  }
  const duration = performance.now() - started;
  latencies.sort((left, right) => left - right);
  const p95 = latencies[Math.ceil(count * 0.95) - 1]!;
  console.log(label, {
    operations: count,
    poolSize,
    elapsedMs: Math.round(duration),
    operationsPerSecond: Math.round(count / (duration / 1_000)),
    p95Ms: Number(p95.toFixed(1)),
  });
  checkBudget(label, p95, ceilingMs);
  return results;
}

function command(form: PublishedRef, idempotencyKey: string) {
  return {
    form,
    idempotencyKey,
    intent: "finalize",
    answers: { name: "Load example" },
  } as const;
}

async function counts(pool: Pool, formId: string) {
  const submissions = await pool.query<{ total: number; collectors: number }>(
    `SELECT count(*)::integer AS total, count(DISTINCT collector_id)::integer AS collectors
     FROM ${schema}.submission
     WHERE tenant_id = $1 AND form_id = $2 AND status = 'finalized'`,
    [tenantId, formId],
  );
  const receipts = await pool.query<{ total: number }>(
    `SELECT count(*)::integer AS total
     FROM ${schema}.receipt AS r
     JOIN ${schema}.submission AS s ON (s.tenant_id, s.id) = (r.tenant_id, r.submission_id)
     WHERE s.tenant_id = $1 AND s.form_id = $2`,
    [tenantId, formId],
  );
  return { ...submissions.rows[0], receipts: receipts.rows[0]?.total };
}

it("evaluates a full 500-answer repeat group without dropping rows", () => {
  const fields = Array.from({ length: 10 }, (_, i) => ({
    id: `field${i}`,
    type: "number",
    label: `Amount ${i}`,
    required: true,
  }));
  const checked = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "report",
        fields: [{ id: "rows", type: "repeat", label: "Rows", maxItems: 50, fields }],
      },
    ],
  });
  if (!checked.ok) throw new Error("Invalid load test definition");
  const answers = {
    rows: Array.from({ length: 50 }, (_, index) => ({
      id: `row${index}`,
      values: Object.fromEntries(fields.map((field) => [field.id, index])),
    })),
  };
  const evaluate = () => validateFinalAnswers(checked.value, answers);
  expect(evaluate()).toMatchObject({ ok: true, value: { answers } });
  const samples = [];
  for (let i = 0; i < 500; i++) {
    const start = performance.now();
    const result = evaluate();
    samples.push(performance.now() - start);
    if (!result.ok) throw new Error("Evaluation failed");
  }
  samples.sort((a, b) => a - b);
  console.log("500-answer final evaluation", { p95Ms: samples[474] });
  checkBudget("500-answer final evaluation", samples[474]!, 10);
});

it("deduplicates hot-form retries while allowing independent respondents to commit", async () => {
  await withLoadDatabase(async (pool) => {
    const store = drizzleFormsStore(drizzle(pool), { tenantIdType: "text", schema });
    const forms = createForms({ store, receiptSecret }).forTenant(tenantId);
    const form = await forms.createForm({ key: "popular", definition });
    const published = await forms.publish({ form });
    const respondents = 128;
    const attempts = 4;

    const receipts = await measureBurst(
      "hot form with retries",
      500,
      respondents * attempts,
      (index) => {
        const respondent = Math.floor(index / attempts);
        return forms
          .forCollector("respondent-" + respondent)
          .submit(command(published.ref, "submit"));
      },
    );

    for (let offset = 0; offset < receipts.length; offset += attempts) {
      const group = receipts.slice(offset, offset + attempts);
      expect(new Set(group.map((receipt) => receipt.submission.id)).size).toBe(1);
      expect(group.filter((receipt) => !receipt.replayed)).toHaveLength(1);
    }

    expect(await counts(pool, form.id)).toEqual({
      total: respondents,
      collectors: respondents,
      receipts: respondents,
    });
  });
}, 60_000);

it("does not overbook under a burst of competing finalizations and retries", async () => {
  await withLoadDatabase(async (pool) => {
    const existingCollectors = 25_000;
    const availableSlots = 32;
    const candidates = 128;
    const attempts = 2;
    const store = drizzleFormsStore(drizzle(pool), { tenantIdType: "text", schema });
    const policy = createCollectorCapacityPolicy({
      store,
      id: "capacity",
      version: 1,
      maxCollectors: existingCollectors + availableSlots,
    });
    const forms = createForms({ store, receiptSecret, policies: [policy] }).forTenant(tenantId);
    const form = await forms.createForm({ key: "capped", definition, policy });
    const published = await forms.publish({ form });

    // Seed history without measuring setup or manufacturing receipts for old submissions.
    await pool.query(
      `INSERT INTO ${schema}.submission
         (tenant_id, id, collector_id, form_id, revision_id, version, status, answers)
       SELECT $1, md5('seed-' || number::text)::uuid, 'seed-' || number::text,
              $2, $3, 1, 'finalized', $4::jsonb
       FROM generate_series(1, $5::integer) AS input(number)`,
      [
        tenantId,
        form.id,
        published.ref.revisionId,
        JSON.stringify({ name: "Seed" }),
        existingCollectors,
      ],
    );
    await pool.query(`VACUUM (ANALYZE) ${schema}.submission`);

    const reports = await measureBurst("revision funnel over 25,000 submissions", 2500, 64, () =>
      forms.getSubmissionFunnelForReview({ form: published.ref }),
    );
    for (const report of reports) {
      expect(report).toMatchObject({ started: existingCollectors, finalized: existingCollectors });
    }

    const summaries = await measureBurst("projected review over 25,000 submissions", 2500, 32, () =>
      forms.querySubmissionsForReview({
        formId: form.id,
        limit: 25,
        answerPaths: ["name"],
        order: { by: { fieldId: "name", valueType: "text" }, direction: "asc" },
      }),
    );
    for (const page of summaries) {
      expect(page.items).toHaveLength(25);
      expect(page.items[0]?.answers).toEqual({ name: "Seed" });
      expect(page.nextCursor).toBeTruthy();
    }

    const results = await measureBurst(
      "last slots on a form with 25,000 historical collectors",
      1000,
      candidates * attempts,
      async (index): Promise<Receipt | "full"> => {
        const candidate = Math.floor(index / attempts);
        const collector = forms.forCollector("candidate-" + candidate);
        try {
          return await collector.submit(command(published.ref, "submit"));
        } catch (error) {
          if (
            error instanceof AcceptanceRefused &&
            error.reason === "COLLECTION_CAPACITY_REACHED"
          ) {
            return "full";
          }
          throw error;
        }
      },
    );

    const accepted = results.filter((result) => result !== "full");
    expect(accepted).toHaveLength(availableSlots * attempts);
    expect(accepted.filter((receipt) => !receipt.replayed)).toHaveLength(availableSlots);
    expect(await counts(pool, form.id)).toEqual({
      total: existingCollectors + availableSlots,
      collectors: existingCollectors + availableSlots,
      receipts: availableSlots,
    });
  });
}, 60_000);
