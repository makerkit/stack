import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePostgresJs } from "drizzle-orm/postgres-js";
import { expect, expectTypeOf, it, vi } from "vite-plus/test";
import {
  AcceptanceRefused,
  createCollectorCapacityPolicy,
  createForms,
  createSingleResponsePolicy,
  defineForm,
  FormsError,
  readHiddenFields,
} from "@makerkit/forms";
import type {
  AcceptancePolicy,
  Definition,
  FlowDefinition,
  FlowField,
  RepeatChildField,
  FormsStore,
  LookupVerifier,
  PreviewProgressRequest,
  PreviewProgressRequestFor,
  PublishedRef,
  Receipt,
  SubmissionExportRevision,
  SubmitRequest,
  SubmitRequestFor,
  StartSubmissionOptions,
  StartSubmissionOptionsFor,
} from "@makerkit/forms";
import {
  formsMigrations,
  isPostgresStorageError,
  migrateForms,
  PostgresStorageError,
  postgresFormsStore,
} from "@makerkit/forms-postgres";
import { isStackError } from "@makerkit/stack-kit";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { PostgresFormsStore, TenantIdType } from "@makerkit/forms-postgres";
import { drizzleFormsStore } from "../src/index.ts";
import {
  installLeadResumeTokens,
  leadDefinition,
  leadQualifier,
} from "./reference/lead-qualifier.ts";

import { installTermSheetLedger, termSheet, termSheetDefinition } from "./reference/term-sheet.ts";
import {
  installRegistrationCheckout,
  paidRegistration,
  paidRegistrationDefinition,
  paidRegistrationPolicy,
} from "./reference/paid-registration.ts";

import {
  installVendorWorkflow,
  vendorDefinition,
  vendorOnboarding,
} from "./reference/vendor-onboarding.ts";
import { schema, schemaSql } from "./schema.ts";

const url = process.env.STACK_TEST_DATABASE_URL;
if (!url) throw new Error("Set STACK_TEST_DATABASE_URL to a disposable PostgreSQL database.");

const secret = "integration-only-secret-32-bytes-long";
const definition = defineForm({
  formatVersion: 1,
  fields: [
    { id: "name", label: "Name", type: "text", required: true },
    { id: "count", label: "Count", type: "number" },
  ],
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function database() {
  return new Pool({ connectionString: url, max: 6, connectionTimeoutMillis: 3_000 });
}

type Db = ReturnType<typeof drizzle>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function withSchema(type: TenantIdType, run: (pool: Pool, db: Db) => Promise<void>) {
  const pool = database();
  try {
    await migrate({ executor: fromPg(pool), migrations: formsMigrations(type), schema });
    await run(pool, drizzle(pool));
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
}

async function publish(db: Db, policy?: AcceptancePolicy<Tx>) {
  const service = createForms({
    store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
    receiptSecret: secret,
    policies: policy ? [policy] : [],
  });
  const forms = service.forTenant("org_1");
  const form = await forms.createForm({
    key: "registrations",
    definition,
    ...(policy ? { policy: { id: policy.id, version: policy.version } } : {}),
  });
  const published = await forms.publish({ form });
  return { forms, published, form, service };
}

function submit(form: PublishedRef, idempotencyKey: string) {
  return { form, answers: { name: "Alex" }, intent: "finalize", idempotencyKey } as const;
}

it("prevents an expired command from writing again after its receipt is purged", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const forms = createForms({ store, receiptSecret: secret, receiptSeconds: 2 }).forTenant("org");
    const form = await forms.createForm({ key: "deadline", definition });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const { rows } = await pool.query<{ now_ms: string }>(
      "SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms",
    );
    const now = Number(rows[0]?.now_ms);

    await expect(
      collector.submit({
        ...submit(published.ref, "too-far"),
        requestExpiresAt: now + 60_000,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    const command = {
      ...submit(published.ref, "lost-confirmation"),
      requestExpiresAt: now + 1_500,
    };
    const receipt = await collector.submit(command);
    await expect(collector.submit(command)).resolves.toEqual({ ...receipt, replayed: true });
    await expect(
      collector.submit({ ...command, requestExpiresAt: command.requestExpiresAt + 1 }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const reference = { form: command.form, idempotencyKey: command.idempotencyKey };
    await expect
      .poll(() => collector.getSubmissionReceipt(reference), { timeout: 3_500 })
      .toBeNull();
    expect(await forms.deleteExpiredReceipts()).toEqual({ deleted: 1 });

    await expect(collector.submit(command)).rejects.toMatchObject({
      code: "SUBMISSION_WINDOW_EXPIRED",
    });
    const { rows: submissions } = await pool.query(`SELECT id FROM ${schema}.submission`);
    expect(submissions).toEqual([{ id: receipt.submission.id }]);
  });
});

it("redacts failed PostgreSQL statements through both bundled adapters", async () => {
  await withSchema("text", async (pool, db) => {
    const { published } = await publish(db);
    await pool.query(
      `ALTER TABLE ${schema}.submission ADD CONSTRAINT reject_test_submission CHECK (false) NOT VALID`,
    );
    const marker = "synthetic private answer";
    const services = [
      createForms({
        store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
        receiptSecret: secret,
      }),
      createForms({
        store: postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema }),
        receiptSecret: secret,
      }),
    ];
    for (const service of services) {
      const collector = service.forTenant("org_1").forCollector("redaction");
      const error = await collector
        .submit({ ...submit(published.ref, "redaction"), answers: { name: marker } })
        .catch((failure: unknown) => failure);

      expect(error).toBeInstanceOf(PostgresStorageError);
      expect(isStackError(error, "STORAGE_FAILURE")).toBe(true);
      expect(error).toMatchObject({
        name: "PostgresStorageError",
        code: "STORAGE_FAILURE",
        sqlState: "23514",
        operation: "statement",
        details: { operation: "statement", sqlState: "23514" },
        retryable: false,
      });
      // The driver error stays on the server as `cause`; serialization leaves it out.
      expect((error as Error).cause).toBeInstanceOf(Error);
      expect(JSON.parse(JSON.stringify(error))).not.toHaveProperty("cause");
      expect(isPostgresStorageError(error, "STORAGE_FAILURE")).toBe(true);
      expect(error).not.toHaveProperty("params");
      expect(String(error)).not.toContain(marker);
      expect(JSON.stringify(error)).not.toContain(marker);
    }
  });
});

it("preserves host writes before and after a caught Forms authoring SQL failure", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, form } = await publish(db);
    await pool.query(`CREATE TABLE ${schema}.host_savepoint_test (event text PRIMARY KEY)`);
    await pool.query(
      `ALTER TABLE ${schema}.form ADD CONSTRAINT reject_test_form CHECK (false) NOT VALID`,
    );

    await db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO ${schemaSql}.host_savepoint_test VALUES ('before')`);
      const author = forms.inTransaction(tx);
      await expect(author.updateDefinition({ form, definition })).rejects.toMatchObject({
        sqlState: "23514",
      });
      await tx.execute(sql`INSERT INTO ${schemaSql}.host_savepoint_test VALUES ('after')`);
    });

    const { rows } = await pool.query(
      `SELECT event FROM ${schema}.host_savepoint_test ORDER BY event`,
    );
    expect(rows).toEqual([{ event: "after" }, { event: "before" }]);
    expect((await forms.getEditableForm(form.id))?.ref).toEqual(form);
  });
});

it("rejects an incomplete schema with the release version number", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    await expect(store.checkSchema()).resolves.toBeUndefined();
    await pool.query(
      `ALTER TABLE ${schema}.submission RENAME COLUMN amends_submission_id TO missing_baseline_column`,
    );
    await expect(store.checkSchema()).rejects.toThrow("Forms release baseline is missing");
  });
});

it.each([
  "column",
  "index",
  "trigger",
  "completion",
  "activity",
  "activityCondition",
  "activityColumn",
  "migrationLink",
  "migrationAction",
  "receiptCheckpoint",
  "receiptFingerprint",
  "occupancyColumn",
  "completionColumn",
])("checks critical schema drift for a missing %s", async (object) => {
  await withSchema("text", async (pool) => {
    const stores = {
      column: `ALTER TABLE ${schema}.submission DROP COLUMN context`,
      index: `DROP INDEX ${schema}.submission_review_revision_status_order_idx`,
      trigger: `ALTER TABLE ${schema}.submission DISABLE TRIGGER submission_collector_occupancy`,
      activity: `ALTER TABLE ${schema}.submission DISABLE TRIGGER submission_save_activity`,
      activityCondition: `
          DROP TRIGGER submission_save_activity ON ${schema}.submission;
          CREATE TRIGGER submission_save_activity BEFORE UPDATE OF version ON ${schema}.submission
          FOR EACH ROW WHEN (OLD.version = NEW.version) EXECUTE FUNCTION ${schema}.track_submission_save();
        `,
      activityColumn: `
          DROP TRIGGER submission_save_activity ON ${schema}.submission;
          CREATE TRIGGER submission_save_activity BEFORE UPDATE OF status ON ${schema}.submission
          FOR EACH ROW WHEN (OLD.version IS DISTINCT FROM NEW.version) EXECUTE FUNCTION ${schema}.track_submission_save();
        `,
      migrationLink: `ALTER TABLE ${schema}.submission DROP CONSTRAINT migration_source`,
      migrationAction: `ALTER TABLE ${schema}.submission DROP CONSTRAINT migration_source,
        ADD CONSTRAINT migration_source FOREIGN KEY (tenant_id, collector_id, migrated_from_id)
        REFERENCES ${schema}.submission (tenant_id, collector_id, id) ON DELETE CASCADE`,
      receiptCheckpoint: `ALTER TABLE ${schema}.receipt DROP COLUMN checkpoint_step_id`,
      receiptFingerprint: `ALTER TABLE ${schema}.receipt ALTER COLUMN fingerprint SET NOT NULL`,
      occupancyColumn: `
          DROP TRIGGER submission_collector_occupancy ON ${schema}.submission;
          CREATE TRIGGER submission_collector_occupancy AFTER INSERT OR UPDATE OF context OR DELETE ON ${schema}.submission
          FOR EACH ROW EXECUTE FUNCTION ${schema}.track_collector_occupancy();
        `,
      completionColumn: `
          DROP TRIGGER submission_finalization ON ${schema}.submission;
          CREATE TRIGGER submission_finalization BEFORE INSERT OR UPDATE OF context ON ${schema}.submission
          FOR EACH ROW EXECUTE FUNCTION ${schema}.track_finalization();
        `,
      completion: `ALTER TABLE ${schema}.submission DISABLE TRIGGER submission_finalization`,
    };
    await pool.query(stores[object as keyof typeof stores]);
    await expect(
      postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema }).checkSchema(),
    ).rejects.toThrow("Forms release baseline is missing");
  });
});

it("rejects wrong same-named indexes and occupancy triggers", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    await pool.query(`
      DROP INDEX ${schema}.submission_review_outcome_order_idx;
      CREATE INDEX submission_review_outcome_order_idx ON ${schema}.submission(outcome_id);
    `);
    await expect(store.checkSchema()).rejects.toThrow("Forms release baseline is missing");
  });
  await withSchema("text", async (pool) => {
    await pool.query(`
      DROP TRIGGER submission_collector_occupancy ON ${schema}.submission;
      CREATE TRIGGER submission_collector_occupancy AFTER INSERT ON ${schema}.submission
        FOR EACH ROW WHEN (NEW.status = 'draft') EXECUTE FUNCTION ${schema}.track_collector_occupancy();
    `);
    await expect(
      postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema }).checkSchema(),
    ).rejects.toThrow("Forms release baseline is missing");
  });
});

it("reports an unmigrated schema from checkSchema as SCHEMA_MISMATCH, not a storage error", async () => {
  const pool = database();
  try {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const missing = {
      name: "FormsError",
      code: "SCHEMA_MISMATCH",
      details: { reason: "installation_missing" },
    };

    // Neither the schema nor its tables exist.
    await expect(store.checkSchema()).rejects.toMatchObject(missing);

    // The schema exists but holds no Forms installation.
    await pool.query(`CREATE SCHEMA ${schema}`);
    await expect(store.checkSchema()).rejects.toMatchObject(missing);
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

it("reports a tampered migration ledger from checkSchema as MIGRATION_CHECKSUM_MISMATCH", async () => {
  await withSchema("text", async (pool) => {
    await pool.query(`UPDATE ${schema}.schema_migrations SET checksum = repeat('a', 64)`);
    await expect(
      postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema }).checkSchema(),
    ).rejects.toMatchObject({ code: "MIGRATION_CHECKSUM_MISMATCH" });
  });
});

it("refuses to migrate an installation to another tenant type with SCHEMA_MISMATCH", async () => {
  await withSchema("text", async (pool) => {
    const executor = fromPg(pool);
    await expect(migrateForms({ executor, tenantIdType: "text", schema })).resolves.toMatchObject({
      version: 1,
      applied: [],
    });
    await expect(migrateForms({ executor, tenantIdType: "uuid", schema })).rejects.toMatchObject({
      name: "FormsError",
      code: "SCHEMA_MISMATCH",
      details: { reason: "tenant_id_type", installed: "text", requested: "uuid" },
    });
    await expect(
      postgresFormsStore(executor, { tenantIdType: "text", schema }).checkSchema(),
    ).resolves.toBeUndefined();
  });
});

const v1Checksums = {
  text: "ad457522fb936a5e4285191ffa521959b6642e7eba193bfa476dba7d16d01619",
  uuid: "ec03510c66f965f2495408b634c51846371cd8ef0b505c1e2798a607debe8ad0",
  bigint: "f534dcd78bcbdba426428f382410477ed375e8415423eca3ca455342801ab390",
};

it.each(["text", "bigint", "uuid"] as const)(
  "upgrades preview %s drafts to a single v1 ledger entry and preserves unknown completion times",
  async (tenantIdType) => {
    const { migrations } = formsMigrations(tenantIdType);
    expect(migrations).toMatchObject([{ version: 1, name: "0001_init" }]);
    expect(createHash("sha256").update(migrations[0]!.sql).digest("hex")).toBe(
      v1Checksums[tenantIdType],
    );
    const pool = database();
    const executor = fromPg(pool);
    try {
      await pool.query(await previewInstallSql(tenantIdType));
      const tenantId = tenantIdType === "uuid" ? crypto.randomUUID() : "42";
      const formId = crypto.randomUUID();
      const revision = crypto.randomUUID();
      const draft = crypto.randomUUID();
      const original = crypto.randomUUID();
      await pool.query(
        `INSERT INTO ${schema}.form (tenant_id,id,key,version,definition) VALUES ($1,$2,'historical',1,$3)`,
        [tenantId, formId, definition],
      );
      await pool.query(
        `INSERT INTO ${schema}.revision (tenant_id,form_id,id,definition) VALUES ($1,$2,$3,$4)`,
        [tenantId, formId, revision, definition],
      );
      await pool.query(
        `INSERT INTO ${schema}.collection (tenant_id,form_id,revision_id,acceptance) VALUES ($1,$2,$3,'open')`,
        [tenantId, formId, revision],
      );
      await pool.query(`UPDATE ${schema}.form SET published_revision_id=$1 WHERE id=$2`, [
        revision,
        formId,
      ]);
      await pool.query(
        `INSERT INTO ${schema}.submission
   (tenant_id,form_id,revision_id,collector_id,id,version,status,answers)
   VALUES ($1,$2,$3,'owner',$4,1,'draft',$6), ($1,$2,$3,'owner',$5,1,'finalized',$6)`,
        [tenantId, formId, revision, draft, original, { name: "Historical" }],
      );
      const store = postgresFormsStore(executor, { tenantIdType, schema });
      await expect(store.checkSchema()).rejects.toMatchObject({ code: "SCHEMA_OUTDATED" });
      const options = { executor, tenantIdType, schema, baseline: 1 };
      expect(await migrateForms(options)).toMatchObject({
        version: 1,
        applied: [],
        baselined: [{ version: 1 }],
      });
      expect(await migrateForms(options)).toMatchObject({ version: 1, applied: [], baselined: [] });
      await store.checkSchema();
      const tenant = createForms({ store, receiptSecret: secret }).forTenant(tenantId);
      const command = {
        submission: { id: draft, version: 1 },
        intent: "finalize",
        idempotencyKey: "upgrade",
      } as const;
      const collector = tenant.forCollector("owner");
      expect(await collector.submit(command)).toMatchObject({
        status: "finalized",
        submission: { id: draft, version: 2 },
      });
      expect((await collector.submit(command)).replayed).toBe(true);
      const page = await tenant.querySubmissionsForReview({
        formId,
        answerPaths: ["name"],
        order: { by: "finalizedAt", direction: "desc" },
      });
      expect(page.items).toMatchObject([
        { id: draft, finalizedAt: expect.any(String), answers: { name: "Historical" } },
        { id: original, finalizedAt: null, answers: { name: "Historical" } },
      ]);
      expect(await tenant.aggregateSubmissionsForReview({ formId })).toMatchObject({
        total: 2,
        finalized: 2,
        timed: 1,
      });
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  },
);

it("reports the installed version and tenant type", async () => {
  const migrations = formsMigrations("text");
  expect(migrations).toMatchObject({ namespace: "forms", defaultSchema: "forms" });
  expect(migrations.migrations.map((migration) => migration.version)).toEqual([1]);
  expect(formsMigrations("text")).toBe(migrations);
  expect(() => formsMigrations("serial" as TenantIdType)).toThrow(FormsError);

  await withSchema("text", async (pool) => {
    await expect(
      postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema }).checkSchema(),
    ).resolves.toBeUndefined();
    await expect(
      postgresFormsStore(fromPg(pool), { tenantIdType: "uuid", schema }).checkSchema(),
    ).rejects.toMatchObject({
      code: "SCHEMA_MISMATCH",
      details: { reason: "tenant_id_type" },
    });
    await pool.query(`DELETE FROM ${schema}.schema_migrations WHERE namespace = 'forms'`);
    await expect(
      postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema }).checkSchema(),
    ).rejects.toMatchObject({ code: "SCHEMA_OUTDATED" });
  });
});

it.each([
  ["uuid", "792badc0-5e3a-4fa4-935b-f2cc55dd2420", "792BADC0-5E3A-4FA4-935B-F2CC55DD2420"],
  ["text", "team:alpha", "team:alpha"],
  ["bigint", "9007199254740993", "09007199254740993"],
] as const)(
  "installs the %s tenant variant and supports direct finalization and replay",
  async (type, tenant, alias) => {
    await withSchema(type, async (pool) => {
      const store = postgresFormsStore(fromPg(pool), { tenantIdType: type, schema });
      await store.checkSchema();
      const service = createForms({ store, receiptSecret: secret });
      const forms = service.forTenant(tenant);
      const form = await forms.createForm({ key: "direct", definition });
      const published = await forms.publish({ form });
      const request = submit(published.ref, "direct-1");
      const receipt = await forms.forCollector("anon-1").submit(request);
      expect(receipt).toMatchObject({ status: "finalized", replayed: false });
      const replay = await service.forTenant(alias).forCollector("anon-1").submit(request);
      expect(replay).toEqual({ ...receipt, replayed: true });
      expect(await forms.forCollector("anon-2").getSubmission(receipt.submission.id)).toBeNull();
      expect(await forms.forCollector("anon-2").submit(request)).toMatchObject({ replayed: false });
    });
  },
);

it("keeps drafts pinned, preserves omitted answers, and replays after closure", async () => {
  await withSchema("text", async (_pool, db) => {
    const { forms, form, published, service } = await publish(db);
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      intent: "save",
      answers: { name: "Alex", count: 1 },
      idempotencyKey: "draft",
    });
    const updated = await forms.updateDefinition({
      form,
      definition: {
        ...definition,
        fields: [{ id: "new", label: "New question", type: "text", required: true }],
      },
    });
    const latest = await forms.publish({ form: updated });
    expect((await forms.getPublishedForm("registrations"))?.ref).toEqual(latest.ref);
    expect((await forms.getRespondentDefinition(published.ref))?.definition).toMatchObject({
      formatVersion: 1,
      fields: [{ id: "name" }, { id: "count" }],
    });
    expect(await service.forTenant("other").getRespondentDefinition(published.ref)).toBeNull();
    await expect(
      service.forTenant("other").forCollector("respondent").submit(submit(published.ref, "draft")),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    await forms.setAcceptance({ form: published.ref, acceptance: "closing" });
    await expect(collector.submit(submit(published.ref, "new"))).rejects.toMatchObject({
      code: "COLLECTION_CLOSED",
    });
    const edit = {
      submission: draft.submission,
      intent: "finalize",
      changes: { set: { count: 0 } },
      idempotencyKey: "final",
    } as const;
    const final = await collector.submit(edit);
    expect(await collector.getSubmission(final.submission.id)).toMatchObject({
      form: published.ref,
      answers: { name: "Alex", count: 0 },
      status: "finalized",
    });
    await forms.setAcceptance({ form: published.ref, acceptance: "closed" });
    expect(await collector.submit(edit)).toEqual({ ...final, replayed: true });
    await expect(collector.submit({ ...edit, changes: { clear: ["name"] } })).rejects.toMatchObject(
      {
        code: "IDEMPOTENCY_CONFLICT",
      },
    );
  });
});

it("looks up committed receipts without collecting again or crossing identity and revision scope", async () => {
  await withSchema("text", async (pool, db) => {
    const accept = vi.fn(async () => {});
    const { forms, published, form, service } = await publish(db, {
      id: "receipt-policy",
      version: 1,
      accept,
    });
    const collector = forms.forCollector("respondent");
    const locator = { form: published.ref, idempotencyKey: "recover-me" };
    expect(await collector.getSubmissionReceipt(locator)).toBeNull();

    const saved = await collector.submit(submit(published.ref, locator.idempotencyKey));
    const next = await forms.updateDefinition({ form, definition });
    const otherRevision = await forms.publish({ form: next, previousAcceptance: "closed" });

    expect(await collector.getSubmissionReceipt(locator)).toEqual({ ...saved, replayed: true });
    expect(
      await collector.getSubmissionReceipt({ ...locator, form: otherRevision.ref }),
    ).toBeNull();
    expect(await forms.forCollector("other").getSubmissionReceipt(locator)).toBeNull();
    expect(
      await service.forTenant("other").forCollector("respondent").getSubmissionReceipt(locator),
    ).toBeNull();
    expect(accept).toHaveBeenCalledTimes(1);

    await pool.query(
      `UPDATE ${schema}.receipt SET expires_at = clock_timestamp() - interval '1 second' WHERE key = $1`,
      [locator.idempotencyKey],
    );
    expect(await collector.getSubmissionReceipt(locator)).toBeNull();

    const erasedLocator = { form: otherRevision.ref, idempotencyKey: "erase-me" };
    const erased = await collector.submit(submit(otherRevision.ref, erasedLocator.idempotencyKey));
    expect(await forms.eraseSubmission(erased.submission.id)).toEqual({ erased: true });
    // Erasure is reported, not mistaken for a write that never committed.
    expect(await collector.getSubmissionReceipt(erasedLocator)).toEqual({ status: "erased" });
    expect(await forms.forCollector("other").getSubmissionReceipt(erasedLocator)).toBeNull();
  });
});

it("restores a historical definition while keeping policy bindings and pinned drafts", async () => {
  await withSchema("text", async (_pool, db) => {
    const oldPolicy = vi.fn(async () => {});
    const currentPolicy = vi.fn(async () => {});
    const service = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
      policies: [
        { id: "review", version: 1, accept: oldPolicy },
        { id: "review", version: 2, accept: currentPolicy },
      ],
    });
    const forms = service.forTenant("org_1");
    const form = await forms.createForm({
      key: "restore",
      definition,
      policy: { id: "review", version: 1 },
    });
    const original = await forms.publish({ form });
    const edited = await forms.updateDefinition({
      form,
      definition: {
        formatVersion: 1,
        fields: [{ id: "department", type: "text", label: "Department", required: true }],
      },
      policy: { id: "review", version: 2 },
    });
    const latest = await forms.publish({ form: edited, previousAcceptance: "closed" });

    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: latest.ref,
      intent: "save",
      answers: { department: "Operations" },
      idempotencyKey: "newer-draft",
    });
    const restore = { form: edited, fromRevisionId: original.ref.revisionId };

    await expect(service.forTenant("org_2").restoreDefinition(restore)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const other = await forms.createForm({ key: "other", definition });
    await expect(forms.restoreDefinition({ ...restore, form: other })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    await expect(
      db.transaction(async (tx) => {
        const author = forms.inTransaction(tx);
        const restored = await author.restoreDefinition(restore);
        expect(restored.version).toBe(edited.version + 1);
        await author.publish({ form: restored });
        throw new Error("Abort publication");
      }),
    ).rejects.toThrow("Abort publication");
    expect((await forms.getEditableForm(form.id))?.ref).toEqual(edited);
    expect((await forms.getPublishedForm("restore"))?.ref).toEqual(latest.ref);

    const restored = await forms.restoreDefinition(restore);
    expect((await forms.getPublishedForm("restore"))?.ref).toEqual(latest.ref);
    expect((await forms.getEditableForm(form.id))?.policy).toEqual({ id: "review", version: 2 });
    await expect(forms.restoreDefinition(restore)).rejects.toMatchObject({
      code: "STALE_REVISION",
    });

    const published = await forms.publish({ form: restored });
    expect(published.definition).toEqual(original.definition);
    expect(published.ref).not.toEqual(original.ref);
    expect((await forms.getRespondentDefinition(original.ref))?.acceptance).toBe("closed");
    expect((await forms.getRespondentDefinition(latest.ref))?.acceptance).toBe("closing");

    await collector.submit(submit(published.ref, "restored-form"));
    const finalized = await collector.submit({
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish-newer-draft",
    });
    expect(await collector.getSubmission(finalized.submission.id)).toMatchObject({
      form: latest.ref,
      answers: { department: "Operations" },
      status: "finalized",
    });
    expect(oldPolicy).not.toHaveBeenCalled();
    expect(currentPolicy).toHaveBeenCalledTimes(2);
  });
});

it("lets exactly one of two concurrent edits advance a draft version", async () => {
  await withSchema("text", async (_pool, db) => {
    const { forms, published } = await publish(db);
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({ ...submit(published.ref, "draft"), intent: "save" });
    const results = await Promise.allSettled(
      [1, 2].map((count) =>
        collector.submit({
          submission: draft.submission,
          intent: "save",
          idempotencyKey: `edit-${count}`,
          changes: { set: { count } },
        }),
      ),
    );

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toMatchObject({ code: "STALE_REVISION" });
    expect((await collector.getSubmission(draft.submission.id))?.ref.version).toBe(2);
  });
});

it("rolls back application rows and forms state, and commits a retried request only once", async () => {
  await withSchema("text", async (pool, db) => {
    await pool.query(`CREATE TABLE ${schema}.reservation (submission_id uuid PRIMARY KEY)`);
    await pool.query(`CREATE TABLE ${schema}.job (submission_id uuid PRIMARY KEY)`);
    let refuse = true;
    let policyCalls = 0;
    const policy = {
      id: "registration",
      version: 1,
      async accept({ tx, submission }) {
        policyCalls++;
        await tx.execute(sql`INSERT INTO ${schemaSql}.reservation VALUES (${submission.ref.id})`);
        if (refuse) throw new AcceptanceRefused("capacity");
      },
    } satisfies AcceptancePolicy<Tx>;
    const { forms, published } = await publish(db, policy);
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({ ...submit(published.ref, "draft"), intent: "save" });
    const request = {
      submission: draft.submission,
      intent: "finalize",
      changes: { set: { count: 5 } },
      idempotencyKey: "final",
    } as const;
    const finalize = () =>
      db.transaction(async (tx) => {
        const result = await forms.inTransaction(tx).forCollector("respondent").submit(request);
        expectTypeOf(result).toEqualTypeOf<Receipt>();
        if (!result.replayed)
          await tx.execute(sql`INSERT INTO ${schemaSql}.job VALUES (${result.submission.id})`);
        return result;
      });

    await expect(finalize()).rejects.toMatchObject({ code: "ACCEPTANCE_REFUSED" });
    expect(await collector.getSubmission(draft.submission.id)).toMatchObject({
      ref: draft.submission,
      status: "draft",
      answers: { name: "Alex" },
    });
    expect((await pool.query(`SELECT * FROM ${schema}.reservation`)).rowCount).toBe(0);
    expect((await pool.query(`SELECT * FROM ${schema}.receipt WHERE key = 'final'`)).rowCount).toBe(
      0,
    );

    refuse = false;
    await expect(
      db.transaction(async (tx) => {
        await forms.inTransaction(tx).forCollector("respondent").submit(request);
        throw new Error("downstream enqueue failed");
      }),
    ).rejects.toThrow("downstream enqueue failed");
    expect((await pool.query(`SELECT * FROM ${schema}.reservation`)).rowCount).toBe(0);
    expect((await pool.query(`SELECT * FROM ${schema}.receipt WHERE key = 'final'`)).rowCount).toBe(
      0,
    );

    const receipts = await Promise.all([finalize(), finalize()]);
    expect(receipts.filter((receipt) => receipt.replayed)).toHaveLength(1);
    expect(policyCalls).toBe(3); // Refusal, failed enqueue, and one committed attempt.
    expect((await pool.query(`SELECT * FROM ${schema}.reservation`)).rowCount).toBe(1);
    expect((await pool.query(`SELECT * FROM ${schema}.job`)).rowCount).toBe(1);
  });
});

it("holds closure until a participating finalization commits", async () => {
  await withSchema("text", async (pool, db) => {
    const entered = barrier();
    const release = barrier();
    const policy = {
      id: "hold",
      version: 1,
      async accept() {
        entered.resolve();
        await release.promise;
      },
    } satisfies AcceptancePolicy<Tx>;
    const { forms, published } = await publish(db, policy);
    const collector = forms.forCollector("respondent");
    const finalizing = collector.submit(submit(published.ref, "before-closure"));
    await Promise.race([
      entered.promise,
      finalizing.then(() => {
        throw new Error("Finalization finished before entering the policy.");
      }),
    ]);
    const closing = forms.setAcceptance({ form: published.ref, acceptance: "closed" });
    try {
      await expect
        .poll(
          async () => {
            const result = await pool.query(
              `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%%UPDATE "${schema}".collection SET acceptance%%'`,
            );
            return result.rowCount;
          },
          { timeout: 2_000 },
        )
        .toBe(1);
    } finally {
      release.resolve();
      await Promise.all([finalizing, closing]);
    }
    await expect(collector.submit(submit(published.ref, "after-closure"))).rejects.toMatchObject({
      code: "COLLECTION_CLOSED",
    });
  });
});

it("rejects malformed identities and request keys before a write", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, published, service } = await publish(db);
    expect(() => service.forTenant("\ud800")).toThrow();
    expect(() => forms.forCollector("\ud800")).toThrow();
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({ ...submit(published.ref, "draft"), intent: "save" });
    const malformed = {
      submission: draft.submission,
      intent: "finalize",
      patch: [{ op: "set", field: "name", value: "Bob" }],
      idempotencyKey: "malformed",
    } as const;
    await expect(collector.submit(malformed)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      collector.submit({ ...submit(published.ref, "bad-value"), answers: { name: "\ud800" } }),
    ).rejects.toMatchObject({ code: "INVALID_ANSWERS" });
    expect((await pool.query(`SELECT status FROM ${schema}.submission`)).rows).toEqual([
      { status: "draft" },
    ]);
  });
});

async function verifyJoinedSerialization<NativeTx>(
  store: FormsStore<NativeTx>,
  wrap: (tx: NativeTx) => NativeTx = (tx) => tx,
): Promise<void> {
  const enteredPolicy = barrier();
  const finishPolicy = barrier();
  let policyCalls = 0;
  const policy = {
    id: "serialize",
    version: 1,
    async accept() {
      policyCalls += 1;
      if (policyCalls === 1) {
        enteredPolicy.resolve();
        await finishPolicy.promise;
      }
    },
  } satisfies AcceptancePolicy<NativeTx>;
  const service = createForms({ store, receiptSecret: secret, policies: [policy] });
  const forms = service.forTenant("org");
  const form = await forms.createForm({
    key: "registered",
    definition,
    policy: { id: policy.id, version: policy.version },
  });
  const published = await forms.publish({ form });
  const request = submit(published.ref, "same-key");

  await store.transaction(async ({ tx }) => {
    const first = forms.inTransaction(tx).forCollector("respondent").submit(request);
    await Promise.race([
      enteredPolicy.promise,
      first.then(() => {
        throw new Error("The policy returned before the test released it.");
      }),
    ]);

    try {
      const second = forms.inTransaction(wrap(tx)).forCollector("respondent").submit(request);
      await expect(second).rejects.toMatchObject({ code: "TRANSACTION_BUSY" });
    } finally {
      finishPolicy.resolve();
      await first;
    }

    const replay = await forms.inTransaction(tx).forCollector("respondent").submit(request);
    expect(replay.replayed).toBe(true);
  });

  expect(policyCalls).toBe(1);
}

it.each(["pg", "wrapped pg", "drizzle"] as const)(
  "rejects overlapping work on the same joined %s transaction",
  async (adapter) => {
    await withSchema("text", async (pool, db) => {
      if (adapter !== "drizzle") {
        await verifyJoinedSerialization(
          postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema }),
          adapter === "wrapped pg" ? (tx) => ({ ...tx }) : undefined,
        );
      } else {
        await verifyJoinedSerialization(drizzleFormsStore(db, { tenantIdType: "text", schema }));
      }

      expect((await pool.query(`SELECT id FROM ${schema}.submission`)).rowCount).toBe(1);
      expect((await pool.query(`SELECT key FROM ${schema}.receipt`)).rowCount).toBe(1);
    });
  },
);

it("rolls back refused submission and policy writes even if the outer transaction continues", async () => {
  await withSchema("text", async (pool, db) => {
    await pool.query(`CREATE TABLE ${schema}.app_write (label text PRIMARY KEY)`);
    const policy = {
      id: "refuse",
      version: 1,
      async accept({ tx }) {
        await tx.execute(sql`INSERT INTO ${schemaSql}.app_write VALUES ('policy')`);
        throw new AcceptanceRefused("capacity");
      },
    } satisfies AcceptancePolicy<Tx>;

    const { forms, published } = await publish(db, policy);
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({ ...submit(published.ref, "start"), intent: "save" });

    await db.transaction(async (tx) => {
      const boundCollector = forms.inTransaction(tx).forCollector("respondent");
      await expect(
        boundCollector.submit({
          submission: draft.submission,
          intent: "finalize",
          changes: { set: { count: 2 } },
          idempotencyKey: "refused",
        }),
      ).rejects.toMatchObject({ code: "ACCEPTANCE_REFUSED" });
      await tx.execute(sql`INSERT INTO ${schemaSql}.app_write VALUES ('unrelated')`);
    });

    const saved = await collector.getSubmission(draft.submission.id);
    expect(saved).toMatchObject({
      ref: draft.submission,
      status: "draft",
      answers: { name: "Alex" },
    });
    expect((await pool.query(`SELECT label FROM ${schema}.app_write`)).rows).toEqual([
      { label: "unrelated" },
    ]);
    expect(
      (await pool.query(`SELECT key FROM ${schema}.receipt WHERE key = 'refused'`)).rowCount,
    ).toBe(0);
  });
});

async function withPostgresJs(
  run: (pool: Pool, executor: ReturnType<typeof fromPostgresJs>) => Promise<void>,
) {
  await withSchema("text", async (pool) => {
    const client = postgres(url!, { max: 1 });
    try {
      await run(pool, fromPostgresJs(client));
    } finally {
      await client.end();
    }
  });
}

it("round trips definitions, drafts, filters and erasure through postgres.js", async () => {
  await withPostgresJs(async (pool, executor) => {
    const forms = createForms({
      store: postgresFormsStore(executor, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    }).forTenant("org");
    const form = await forms.createForm({ key: "survey", definition });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("person");
    const draft = await collector.submit({ ...submit(published.ref, "draft"), intent: "save" });
    const final = await collector.submit({
      submission: draft.submission,
      changes: { set: { count: 3 } },
      intent: "finalize",
      idempotencyKey: "final",
    });

    expect(await collector.getSubmission(final.submission.id)).toMatchObject({
      answers: { name: "Alex", count: 3 },
    });
    const results = await forms.listSubmissionsForReview({
      formId: form.id,
      answers: [{ fieldId: "count", op: "equals", value: 3 }],
    });
    expect(results.items.map((row) => row.id)).toEqual([final.submission.id]);
    expect(await forms.eraseCollectorSubmissions({ collectorId: "person" })).toEqual({
      erased: 1,
      hasMore: false,
    });
    expect((await pool.query(`SELECT id FROM ${schema}.submission`)).rowCount).toBe(0);
  });
});

it("repairs double-encoded postgres.js rows without changing receipt or revision identities", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, form, published } = await publish(db);
    const collector = forms.forCollector("legacy");
    const request = submit(published.ref, "recover");
    const receipt = await collector.submit(request);

    // Simulate a mixed installation. These columns accepted stringified JSON
    // before the adapter bound these parameters as text.
    await pool.query(`
      UPDATE ${schema}.form SET definition = to_jsonb(definition::text);
      UPDATE ${schema}.revision SET definition = to_jsonb(definition::text);
      UPDATE ${schema}.submission SET answers = to_jsonb(answers::text);
      INSERT INTO ${schema}.submission_score (tenant_id, submission_id, scores)
      SELECT tenant_id, id, to_jsonb('{"points":5}'::text) FROM ${schema}.submission;
    `);
    await expect(forms.getEditableForm(form.id)).rejects.toMatchObject({
      code: "UNSUPPORTED_DEFINITION",
    });
    const repair = await readFile(
      new URL("../../../docs/repair-postgres-js.sql", import.meta.url),
      "utf8",
    );
    const repairSql = repair.replaceAll(/\bforms\./g, `${schema}.`);
    await pool.query(repairSql);
    await pool.query(repairSql);

    expect((await forms.getEditableForm(form.id))?.ref).toEqual(form);
    expect(await collector.getSubmission(receipt.submission.id)).toMatchObject({
      form: published.ref,
      answers: { name: "Alex" },
    });
    expect(await collector.submit(request)).toEqual({ ...receipt, replayed: true });
    expect((await pool.query(`SELECT scores FROM ${schema}.submission_score`)).rows).toEqual([
      { scores: { points: 5 } },
    ]);
  });
});

it("commits host work after a joined postgres.js policy handles a statement failure", async () => {
  await withPostgresJs(async (pool, executor) => {
    await pool.query(`CREATE TABLE ${schema}.marker (id integer PRIMARY KEY)`);
    const policy: AcceptancePolicy<SqlExecutor> = {
      id: "limit",
      version: 1,
      async accept({ tx }) {
        try {
          await tx.query(`INSERT INTO ${schema}.marker VALUES (1)`, []);
        } catch (error) {
          if ((error as { code?: string }).code !== "23505") throw error;
          throw new AcceptanceRefused("capacity");
        }
      },
    };
    const forms = createForms({
      store: postgresFormsStore(executor, { tenantIdType: "text", schema }),
      receiptSecret: secret,
      policies: [policy],
    }).forTenant("org");
    // Publish with pg so this also isolates the transaction behavior from JSON encoding.
    const author = createForms({
      store: postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema }),
      receiptSecret: secret,
      policies: [policy],
    }).forTenant("org");
    const form = await author.createForm({
      key: "capacity",
      definition,
      policy: { id: "limit", version: 1 },
    });
    const published = await author.publish({ form });

    await executor.transaction(async (tx) => {
      await tx.query(`INSERT INTO ${schema}.marker VALUES (1)`, []);
      const collector = forms.inTransaction(tx).forCollector("person");
      await expect(collector.submit(submit(published.ref, "refused"))).rejects.toMatchObject({
        code: "ACCEPTANCE_REFUSED",
      });
      await tx.query(`INSERT INTO ${schema}.marker VALUES (2)`, []);
    });

    expect((await pool.query(`SELECT id FROM ${schema}.marker ORDER BY id`)).rows).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
    expect((await pool.query(`SELECT id FROM ${schema}.submission`)).rowCount).toBe(0);
    expect((await pool.query(`SELECT key FROM ${schema}.receipt`)).rowCount).toBe(0);
  });
});

it("keeps the Drizzle postgres.js host transaction usable after a refused statement", async () => {
  await withSchema("text", async (pool) => {
    await pool.query(`
      CREATE TABLE ${schema}.marker (id integer PRIMARY KEY);
      ALTER TABLE ${schema}.form ADD CONSTRAINT app_check CHECK (key <> 'refused')
    `);
    const client = postgres(url!, { max: 1 });
    try {
      const db = drizzlePostgresJs(client);
      const forms = createForms({
        store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
        receiptSecret: secret,
      }).forTenant("org");

      await db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO ${schemaSql}.marker VALUES (1)`);
        const author = forms.inTransaction(tx);
        await expect(author.createForm({ key: "refused", definition })).rejects.toMatchObject({
          code: "STORAGE_FAILURE",
        });
        await author.createForm({ key: "accepted", definition });
      });

      expect((await pool.query(`SELECT id FROM ${schema}.marker`)).rows).toEqual([{ id: 1 }]);
      expect((await pool.query(`SELECT key FROM ${schema}.form`)).rows).toEqual([
        { key: "accepted" },
      ]);
    } finally {
      await client.end();
    }
  });
});

it("refuses a root executor in inTransaction, whose statements would each autocommit", async () => {
  await withSchema("text", async (pool, db) => {
    const root = fromPg(pool);
    const forms = createForms({
      store: postgresFormsStore(root, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    }).forTenant("org");
    const refusal = {
      code: "INVALID_REQUEST",
      details: { path: "tx", reason: "not_a_transaction" },
    };

    // A root executor is a SqlExecutor too, so this type-checks.
    expect(() => forms.inTransaction(root)).toThrow(expect.objectContaining(refusal));
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    expect(() => store.bind(db as never)).toThrow(expect.objectContaining(refusal));
    await expect(async () => store.savepoint(db as never, async () => true)).rejects.toMatchObject(
      refusal,
    );

    await root.transaction(async (tx) => {
      expect(forms.inTransaction(tx)).toBeDefined();
    });
  });
});

it("recomputes the active route on a draft change and excludes skipped data on finalization", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "flow",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "questions",
            fields: [
              { id: "business", label: "Business purchase", type: "boolean", required: true },
            ],
            branches: [
              {
                when: {
                  op: "all",
                  conditions: [
                    { op: "present", field: "business" },
                    { op: "not", condition: { field: "business", equals: true } },
                  ],
                },
                to: "finish",
              },
            ],
          },
          {
            id: "billing",
            fields: [{ id: "company", label: "Company", type: "text", required: true }],
          },
          {
            id: "finish",
            fields: [{ id: "note", label: "Note", type: "text" }],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: { business: true, company: "Example" },
    });

    const changed = await collector.submit({
      submission: draft.submission,
      intent: "save",
      idempotencyKey: "change",
      changes: { set: { business: false } },
    });

    const progress = await collector.getProgress(changed.submission.id);
    expect(progress?.steps.map((step) => step.id)).toEqual(["questions", "finish"]);
    const saved = await collector.getSubmission(changed.submission.id);
    expect(saved?.answers).toEqual({ business: false, company: "Example" });

    const final = await collector.submit({
      submission: changed.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    });
    const accepted = await collector.getSubmission(final.submission.id);
    expect(accepted?.answers).toEqual({ business: false });
    expect(await forms.forCollector("other").getProgress(final.submission.id)).toBeNull();
  });
});

it.each(["owned", "joined"])("rejects policy reentry into a %s transaction", async (mode) => {
  await withSchema("text", async (pool, db) => {
    const policy = {
      id: "reentry",
      version: 1,
      async accept({ tx }) {
        await expect(reenter(tx)).rejects.toMatchObject({ code: "TRANSACTION_BUSY" });
      },
    } satisfies AcceptancePolicy<Tx>;
    const { forms, published } = await publish(db, policy);
    const request = submit(published.ref, "key");
    const reenter = (tx: Tx) => forms.inTransaction(tx).forCollector("respondent").submit(request);
    if (mode === "owned") {
      await forms.forCollector("respondent").submit(request);
    } else {
      await db.transaction((tx) => reenter(tx));
    }

    expect((await pool.query(`SELECT id FROM ${schema}.submission`)).rowCount).toBe(1);
  });
});

it("persists repeating items by stable identity, replays canonical input, and preserves a refused edit", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "registration",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "registration",
            fields: [
              { id: "contact", label: "Contact", type: "text", required: true },
              {
                id: "guests",
                label: "Guests",
                type: "repeat",
                minItems: 1,
                maxItems: 4,
                fields: [
                  { id: "name", label: "Name", type: "text", required: true },
                  { id: "meal", label: "Meal", type: "text" },
                ],
              },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: {
        contact: "Alex",
        guests: [
          { id: "first", values: { name: "Sam", meal: "vegetarian" } },
          { id: "second", values: {} },
        ],
      },
    });

    await expect(
      collector.submit({
        submission: draft.submission,
        intent: "save",
        idempotencyKey: "invalid-value",
        changes: {
          set: {
            guests: [
              { id: "second", values: { name: "x".repeat(4097) } },
              { id: "first", values: { name: "Sam" } },
            ],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "too_long", path: ["guests", "second", "name"] }],
    });

    const rejected = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
      changes: {
        set: {
          guests: [
            { id: "second", values: {} },
            { id: "first", values: { name: "Sam", meal: "vegetarian" } },
          ],
        },
      },
    } as const;
    await expect(collector.submit(rejected)).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "required", path: ["guests", "second", "name"] }],
    });
    expect((await collector.getSubmission(draft.submission.id))?.ref).toEqual(draft.submission);

    const finalRequest = {
      ...rejected,
      changes: {
        set: {
          guests: [
            { id: "second", values: { name: "Jo" } },
            { id: "first", values: { name: "Sam", meal: "vegetarian" } },
          ],
        },
      },
    };
    const receipt = await collector.submit(finalRequest);
    expect(await collector.getSubmission(receipt.submission.id)).toMatchObject({
      status: "finalized",
      answers: { contact: "Alex", guests: finalRequest.changes.set.guests },
    });

    const replay = await collector.submit({
      ...finalRequest,
      changes: {
        set: {
          guests: [
            { id: "second", values: { name: "Jo" } },
            { id: "first", values: { meal: "vegetarian", name: "Sam" } },
          ],
        },
      },
    });
    expect(replay).toEqual({ ...receipt, replayed: true });
  });
});

it("previews calculations, rejects client-supplied values, and persists the final result", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "calculation",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "registration",
            fields: [
              { id: "tables", label: "Tables", type: "number", required: true },
              {
                id: "seats",
                label: "Seats",
                type: "calculated",
                formula: {
                  op: "multiply",
                  left: { op: "field", field: "tables" },
                  right: { op: "value", value: 4 },
                },
              },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: { tables: 3 },
    });
    expect((await collector.getProgress(draft.submission.id))?.calculations).toEqual({ seats: 12 });
    expect((await collector.getSubmission(draft.submission.id))?.answers).toEqual({ tables: 3 });

    const finalize = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    } as const;
    await expect(
      collector.submit({
        ...finalize,
        changes: { set: { seats: 100 } },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "read_only", path: ["seats"] }],
    });

    const receipt = await collector.submit({
      ...finalize,
      changes: { set: { tables: 5 } },
    });
    expect(await collector.getSubmission(receipt.submission.id)).toMatchObject({
      status: "finalized",
      answers: { tables: 5, seats: 20 },
    });
    expect(await collector.getProgress(receipt.submission.id)).toMatchObject({
      complete: true,
      calculations: { seats: 20 },
    });
  });
});

it("keeps quiz keys and scores out of respondent reads and rolls back scoring with a refusal", async () => {
  await withSchema("text", async (pool, db) => {
    let refuse = true;
    const policy = {
      id: "review",
      version: 1,
      async accept({ privateScores, submission }) {
        expect(privateScores).toEqual({ points: 1 });
        expect(Object.isFrozen(privateScores)).toBe(true);
        expect(submission.answers).toEqual({ answer: "b" });
        expect(submission.outcomeId).toBe("passed");
        if (refuse) throw new AcceptanceRefused("test");
      },
    } satisfies AcceptancePolicy<Tx>;
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret, policies: [policy] });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "quiz",
      policy: { id: policy.id, version: policy.version },
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "quiz",
            fields: [
              {
                id: "answer",
                label: "Question",
                type: "choice",
                required: true,
                options: [
                  { id: "a", label: "A" },
                  { id: "b", label: "B" },
                ],
              },
            ],
            layout: [
              { type: "heading", text: "Knowledge check" },
              { type: "field", field: "answer" },
            ],
          },
        ],
        privateScores: [{ id: "points", formula: { op: "match", field: "answer", equals: "b" } }],
        outcomes: [
          { id: "passed", label: "Passed" },
          { id: "review", label: "Review the material" },
        ],
        defaultOutcome: "review",
        privateOutcomeRules: [{ when: { field: "points", equals: 1 }, outcomeId: "passed" }],
      },
    });
    const published = await forms.publish({ form });
    expect(published.definition).not.toHaveProperty("privateScores");
    expect(published.definition).not.toHaveProperty("privateOutcomeRules");
    expect((await forms.getRevisionForReview(published.ref))?.definition).toHaveProperty(
      "privateOutcomeRules",
    );
    expect((await forms.getRevisionForReview(published.ref))?.definition).toHaveProperty(
      "privateScores",
    );
    expect(await service.forTenant("another-org").getRevisionForReview(published.ref)).toBeNull();
    expect((await forms.getPublishedForm("quiz"))?.definition).not.toHaveProperty("privateScores");
    const respondentDefinition = (await forms.getRespondentDefinition(published.ref))?.definition;
    expect(respondentDefinition).not.toHaveProperty("privateScores");
    expect(respondentDefinition).not.toHaveProperty("privateOutcomeRules");
    expect(respondentDefinition).toMatchObject({
      steps: [
        {
          layout: [
            { type: "heading", text: "Knowledge check" },
            { type: "field", field: "answer" },
          ],
        },
      ],
    });

    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: { answer: "b" },
    });
    const draftView = await collector.getSubmissionView(draft.submission.id);
    expect(draftView?.progress).not.toHaveProperty("calculations");
    expect(draftView?.progress).not.toHaveProperty("outcomeId");
    expect(draftView?.publication.definition).not.toHaveProperty("privateOutcomeRules");

    const preview = await collector.previewFinalization({ submission: draft.submission });
    expect(preview).toEqual({
      form: published.ref,
      submission: draft.submission,
      answers: { answer: "b" },
      token: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await expect(
      forms.forCollector("other").previewFinalization({
        submission: draft.submission,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const otherDraft = await collector.submit({
      form: published.ref,
      intent: "save",
      idempotencyKey: "start-another-draft",
      answers: { answer: "b" },
    });
    await expect(
      collector.submit({
        submission: otherDraft.submission,
        intent: "finalize",
        idempotencyKey: "use-other-preview",
        expectedPreviewToken: preview.token,
      }),
    ).rejects.toMatchObject({ code: "PREVIEW_MISMATCH" });

    const request = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
      expectedPreviewToken: preview.token,
    } as const;
    await expect(
      collector.submit({
        ...request,
        changes: { set: { answer: "a" } },
      }),
    ).rejects.toMatchObject({ code: "PREVIEW_MISMATCH" });
    await expect(collector.submit(request)).rejects.toMatchObject({ code: "ACCEPTANCE_REFUSED" });
    expect(
      (await pool.query(`SELECT submission_id FROM ${schema}.submission_score`)).rowCount,
    ).toBe(0);
    expect((await collector.getSubmission(draft.submission.id))?.status).toBe("draft");

    refuse = false;
    const receipt = await collector.submit(request);
    expect(receipt).not.toHaveProperty("privateScores");
    expect(receipt.outcomeId).toBe("passed");
    expect(await collector.getProgress(receipt.submission.id)).toMatchObject({
      outcomeId: "passed",
    });
    expect(await collector.submit(request)).toEqual({ ...receipt, replayed: true });

    expect(await collector.getSubmission(receipt.submission.id)).toEqual({
      ref: receipt.submission,
      form: published.ref,
      status: "finalized",
      answers: { answer: "b" },
      outcomeId: "passed",
    });
    expect(await forms.getSubmissionForReview(receipt.submission.id)).toMatchObject({
      status: "finalized",
      answers: { answer: "b" },
      privateScores: { points: 1 },
    });
    expect(
      await service.forTenant("another-org").getSubmissionForReview(receipt.submission.id),
    ).toBeNull();
  });
});

it("rotates receipt and cursor signatures while accepting both deployment keys", async () => {
  await withSchema("text", async (_pool, db) => {
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const nextSecret = "integration-only-next-receipt-secret";
    const original = createForms({ store, receiptSecret: secret }).forTenant("org");
    const staged = createForms({
      store,
      receiptSecret: secret,
      receiptVerificationSecrets: [nextSecret],
    }).forTenant("org");
    const rotated = createForms({
      store,
      receiptSecret: nextSecret,
      receiptVerificationSecrets: [secret],
    }).forTenant("org");
    const retired = createForms({ store, receiptSecret: nextSecret }).forTenant("org");

    const form = await original.createForm({ key: "rotation", definition });
    const publication = await original.publish({ form });
    const originalCollector = original.forCollector("respondent");
    const rotatedCollector = rotated.forCollector("respondent");
    const retiredCollector = retired.forCollector("respondent");
    const originalRequest = submit(publication.ref, "before-rotation");
    const saved = await originalCollector.submit(originalRequest);
    await originalCollector.submit(submit(publication.ref, "second"));
    await originalCollector.submit(submit(publication.ref, "third"));

    const history = { formId: form.id, limit: 1 };
    const review = { ...history, revisionId: publication.ref.revisionId };
    const collectorCursor = (await originalCollector.listSubmissions(history)).nextCursor;
    const reviewerCursor = (await original.listSubmissionsForReview(review)).nextCursor;
    if (!collectorCursor || !reviewerCursor) throw new Error("Expected signed cursors.");

    expect(await rotatedCollector.submit(originalRequest)).toEqual({ ...saved, replayed: true });
    await expect(
      rotatedCollector.submit({ ...originalRequest, answers: { name: "Different" } }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const newRequest = submit(publication.ref, "after-rotation");
    const fresh = await rotatedCollector.submit(newRequest);
    await expect(originalCollector.submit(newRequest)).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    expect(await staged.forCollector("respondent").submit(newRequest)).toEqual({
      ...fresh,
      replayed: true,
    });

    const newCollectorCursor = (
      await rotatedCollector.listSubmissions({
        ...history,
        cursor: collectorCursor,
      })
    ).nextCursor;
    const newReviewerCursor = (
      await rotated.listSubmissionsForReview({
        ...review,
        cursor: reviewerCursor,
      })
    ).nextCursor;
    if (!newCollectorCursor || !newReviewerCursor) throw new Error("Expected rotated cursors.");
    expect(newReviewerCursor.filterKey).not.toBe(reviewerCursor.filterKey);
    expect(
      (await retiredCollector.listSubmissions({ ...history, cursor: newCollectorCursor })).items,
    ).toHaveLength(1);
    expect(
      (await retired.listSubmissionsForReview({ ...review, cursor: newReviewerCursor })).items,
    ).toHaveLength(1);
    await expect(
      retiredCollector.listSubmissions({ ...history, cursor: collectorCursor }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      retired.listSubmissionsForReview({ ...review, cursor: reviewerCursor }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(retiredCollector.submit(originalRequest)).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });

    expect(await rotated.eraseSubmission(saved.submission.id)).toEqual({ erased: true });
    await expect(retiredCollector.submit(originalRequest)).rejects.toMatchObject({
      code: "SUBMISSION_ERASED",
    });
  });
});

it("lists only a collector's history and signs its keyset positions", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, published, service } = await publish(db);
    const collector = forms.forCollector("respondent");
    const other = forms.forCollector("other");
    const drafts: Receipt[] = [];
    for (const key of ["one", "two", "three"]) {
      drafts.push(await collector.submit({ ...submit(published.ref, key), intent: "save" }));
    }
    const [first, second, third] = drafts;
    if (!first || !second || !third) throw new Error("Expected three drafts.");
    const final = await collector.submit(submit(published.ref, "finalized"));
    await other.submit({ ...submit(published.ref, "hidden"), intent: "save" });
    await pool.query(`UPDATE ${schema}.submission SET last_saved_at = '2001-01-01T00:00:00Z'`);
    const renewed = await collector.submit({
      submission: first.submission,
      intent: "save",
      idempotencyKey: "renew",
    });

    const input = { formId: published.ref.id, status: "draft", limit: 1 } as const;
    const page = await collector.listSubmissions(input);
    expect(page.items).toMatchObject([
      { ref: renewed.submission, form: published.ref, status: "draft" },
    ]);
    expect(page.items[0]).not.toHaveProperty("answers");
    expect(page.items[0]).not.toHaveProperty("context");
    expect(page.items[0]).not.toHaveProperty("privateScores");
    const cursor = page.nextCursor;
    if (!cursor) throw new Error("Expected another page.");

    const tenant = service.forTenant("other-tenant").forCollector("respondent");
    expect(await tenant.listSubmissions(input)).toEqual({ items: [], nextCursor: null });
    await expect(tenant.listSubmissions({ ...input, cursor })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(other.listSubmissions({ ...input, cursor })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(
      collector.listSubmissions({ ...input, status: "finalized", cursor }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      collector.listSubmissions({ ...input, formId: crypto.randomUUID(), cursor }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      collector.listSubmissions({
        ...input,
        cursor: { ...cursor, lastSavedAt: "2002-01-01T00:00:00.000Z" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    const next = await collector.listSubmissions({ ...input, cursor });
    if (!next.nextCursor) throw new Error("Expected the final tied row.");
    const last = await collector.listSubmissions({ ...input, cursor: next.nextCursor });
    expect(last.nextCursor).toBeNull();
    const tiedIds = [...next.items, ...last.items].map(({ ref }) => ref.id);
    expect(tiedIds).toEqual([second.submission.id, third.submission.id].sort().reverse());
    expect(await collector.listSubmissions({ ...input, status: "finalized" })).toMatchObject({
      items: [{ ref: final.submission }],
      nextCursor: null,
    });
    expect(await collector.getSubmissionView(renewed.submission.id)).toMatchObject({
      submission: { ref: renewed.submission, answers: { name: "Alex" } },
      publication: { ref: published.ref },
    });
  });
});

it("lists tenant-scoped submission summaries with stable timestamp ties and bound filters", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret });
    const forms = service.forTenant("org");
    const form = await forms.createForm({ key: "list", definition });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const finalized = await Promise.all([
      collector.submit(submit(published.ref, "first")),
      collector.submit(submit(published.ref, "second")),
    ]);
    const draft = await collector.submit({ ...submit(published.ref, "draft"), intent: "save" });
    await pool.query(`UPDATE ${schema}.submission SET created_at = '2026-12-01T12:30:00.123Z'`);

    const initial = { formId: form.id, status: "finalized", limit: 1 } as const;
    const page = await forms.listSubmissionsForReview(initial);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toEqual({
      id: page.nextCursor?.id,
      form: published.ref,
      status: "finalized",
      createdAt: "2026-12-01T12:30:00.123Z",
    });
    if (!page.nextCursor) throw new Error("Expected a continuation cursor.");

    const next = await forms.listSubmissionsForReview({ ...initial, cursor: page.nextCursor });
    expect(next.nextCursor).toBeNull();
    expect([...page.items, ...next.items].map((item) => item.id)).toEqual(
      finalized
        .map((receipt) => receipt.submission.id)
        .sort()
        .reverse(),
    );
    expect(
      (await forms.listSubmissionsForReview({ formId: form.id, status: "draft" })).items,
    ).toMatchObject([{ id: draft.submission.id, status: "draft" }]);

    await expect(
      forms.listSubmissionsForReview({
        ...initial,
        status: "draft",
        cursor: page.nextCursor,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      forms.listSubmissionsForReview({
        ...initial,
        cursor: { ...page.nextCursor, createdAt: "2026-02-30T12:30:00.123Z" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      forms.listSubmissionsForReview({ formId: form.id, limit: 101 }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(await service.forTenant("other").listSubmissionsForReview(initial)).toEqual({
      items: [],
      nextCursor: null,
    });
  });
});

it("erases scored submissions atomically and prevents an old creation key from recreating them", async () => {
  await withSchema("text", async (pool, db) => {
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret });
    const forms = service.forTenant("org");
    const ref = await forms.createForm({
      key: "erasable",
      definition: {
        formatVersion: 2,
        steps: [{ id: "form", fields: definition.fields }],
        privateScores: [{ id: "points", formula: { op: "value", value: 1 } }],
      },
    });
    const published = await forms.publish({ form: ref });
    const collector = forms.forCollector("respondent");
    const request = submit(published.ref, "original");
    const receipt = await collector.submit(request);
    const id = receipt.submission.id;

    expect(await service.forTenant("other").eraseSubmission(id)).toEqual({ erased: false });
    await expect(
      db.transaction(async (tx) => {
        expect(await forms.inTransaction(tx).eraseSubmission(id)).toEqual({ erased: true });
        throw new Error("rollback erasure");
      }),
    ).rejects.toThrow("rollback erasure");
    expect(await forms.getSubmissionForReview(id)).toMatchObject({ privateScores: { points: 1 } });
    expect((await collector.submit(request)).replayed).toBe(true);

    expect(await forms.eraseSubmission(id)).toEqual({ erased: true });
    expect(await forms.eraseSubmission(id)).toEqual({ erased: false });
    expect(await forms.getSubmissionForReview(id)).toBeNull();
    expect(
      (await pool.query(`SELECT submission_id FROM ${schema}.submission_score`)).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query(
          `SELECT submission_id, fingerprint, status, version FROM ${schema}.receipt`,
        )
      ).rows,
    ).toEqual([{ submission_id: null, fingerprint: null, status: null, version: null }]);
    await expect(collector.submit(request)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
    await expect(
      collector.submit({ ...request, answers: { name: "Different" } }),
    ).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });

    await pool.query(
      `UPDATE ${schema}.receipt SET expires_at = clock_timestamp() - interval '1 second'`,
    );
    const fresh = await collector.submit(request);
    expect(fresh.replayed).toBe(false);
    expect(fresh.submission.id).not.toBe(id);
  });
});

it("erases only bounded batches selected by form, tenant, and creation time", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, form, published, service } = await publish(db);
    const collector = forms.forCollector("respondent");
    const older = await collector.submit({ ...submit(published.ref, "old"), intent: "save" });
    const recent = await collector.submit(submit(published.ref, "recent"));
    const secondOld = await collector.submit(submit(published.ref, "second-old"));
    await pool.query(
      `UPDATE ${schema}.submission SET created_at = '2025-01-01T00:00:00.000Z' WHERE id = ANY($1::uuid[])`,
      [[older.submission.id, secondOld.submission.id]],
    );

    const other = service.forTenant("other");
    const otherForm = await other.createForm({ key: "other", definition });
    const otherPublished = await other.publish({ form: otherForm });
    const otherReceipt = await other
      .forCollector("respondent")
      .submit(submit(otherPublished.ref, "old"));
    const filter = { formId: form.id, createdBefore: "2026-01-01T00:00:00.000Z", limit: 1 };
    expect(await forms.eraseSubmissionBatch(filter)).toEqual({ erased: 1, hasMore: true });
    expect(await forms.eraseSubmissionBatch(filter)).toEqual({ erased: 1, hasMore: false });
    expect(await forms.eraseSubmissionBatch(filter)).toEqual({ erased: 0, hasMore: false });
    expect(await forms.getSubmissionForReview(recent.submission.id)).not.toBeNull();
    expect(await forms.eraseSubmissionBatch({ all: true })).toEqual({ erased: 1, hasMore: false });
    expect(await other.getSubmissionForReview(otherReceipt.submission.id)).not.toBeNull();
  });
});

async function waitForSubmissionLock(pool: Pool): Promise<void> {
  await expect
    .poll(
      async () => {
        const result = await pool.query(`
      SELECT 1 FROM pg_stat_activity
      WHERE wait_event_type = 'Lock'
        AND position('"${schema}".submission' in query) > 0
        AND position('FOR UPDATE' in query) > 0
    `);
        return result.rowCount;
      },
      { timeout: 2_000 },
    )
    .toBe(1);
}

it("skips a locked amendment draft while retention holds its predecessor lock", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const forms = createForms({ store, receiptSecret: secret }).forTenant("org");
    const form = await forms.createForm({ key: "amendment-retention", definition });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const original = await collector.submit(submit(published.ref, "original"));
    const draft = await collector.submit({
      ...submit(published.ref, "amendment"),
      intent: "save",
      amendsSubmissionId: original.submission.id,
    });
    const selector = { formId: form.id, limit: 2 };

    const eraser = await pool.connect();
    let finalizing: Promise<unknown> | undefined;
    try {
      await eraser.query("BEGIN");
      await eraser.query(
        `SELECT 1 FROM ${schema}.submission WHERE tenant_id = 'org' AND id = $1 FOR UPDATE`,
        [original.submission.id],
      );
      finalizing = collector
        .submit({ submission: draft.submission, intent: "finalize", idempotencyKey: "finish" })
        .catch((error: unknown) => error);

      // Finalization already owns the draft lock and is waiting for the predecessor.
      await waitForSubmissionLock(pool);
      const erased = await forms.inTransaction(eraser).eraseSubmissionBatch(selector);
      expect(erased).toEqual({ erased: 1, hasMore: true });
      expect(await forms.inTransaction(eraser).eraseSubmissionBatch(selector)).toEqual({
        erased: 0,
        hasMore: true,
      });
      await eraser.query("COMMIT");
    } finally {
      try {
        if (eraser.getTransactionStatus() !== "I") await eraser.query("ROLLBACK");
      } finally {
        eraser.release();
        await finalizing;
      }
    }

    expect(await finalizing).toMatchObject({ code: "NOT_FOUND" });
    expect(await forms.eraseSubmissionBatch(selector)).toEqual({ erased: 1, hasMore: false });
  });
});

it("erases one collector in bounded batches and reports rows skipped under lock", async () => {
  await withSchema("text", async (pool, db) => {
    const { service, forms, form, published } = await publish(db);
    const collector = forms.forCollector("person");
    const originalRequest = submit(published.ref, "original");
    const original = await collector.submit(originalRequest);
    const correctionRequest = {
      ...submit(published.ref, "correction-draft"),
      intent: "save",
      amendsSubmissionId: original.submission.id,
    } as const;
    const correction = await collector.submit(correctionRequest);
    const finalCorrection = await collector.submit({
      ...submit(published.ref, "correction"),
      amendsSubmissionId: original.submission.id,
    });

    const secondForm = await forms.createForm({ key: "another", definition });
    const second = await forms.publish({ form: secondForm });
    const otherForm = await collector.submit(submit(second.ref, "other-form"));
    const otherCollector = forms.forCollector("someone-else");
    const untouched = await otherCollector.submit(submit(published.ref, "not-selected"));

    const otherTenant = service.forTenant("org_2");
    const otherTenantForm = await otherTenant.createForm({ key: "registrations", definition });
    const otherPublication = await otherTenant.publish({ form: otherTenantForm });
    const samePersonThere = otherTenant.forCollector("person");
    const otherTenantReceipt = await samePersonThere.submit(
      submit(otherPublication.ref, "other-tenant"),
    );

    await expect(forms.eraseCollectorSubmissions({ collectorId: "" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });

    const lock = await pool.connect();
    try {
      await lock.query("BEGIN");
      await lock.query(`SELECT id FROM ${schema}.submission WHERE id = $1 FOR UPDATE`, [
        correction.submission.id,
      ]);
      const filter = { collectorId: "person", formId: form.id, limit: 1 };
      expect(await forms.eraseCollectorSubmissions(filter)).toEqual({ erased: 1, hasMore: true });
      expect(await forms.eraseCollectorSubmissions(filter)).toEqual({ erased: 1, hasMore: true });
      expect(await forms.eraseCollectorSubmissions(filter)).toEqual({ erased: 0, hasMore: true });
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }

    expect(await collector.getSubmission(original.submission.id)).toBeNull();
    expect(await collector.getSubmission(finalCorrection.submission.id)).toBeNull();
    expect(await collector.getSubmission(otherForm.submission.id)).not.toBeNull();
    expect(await forms.eraseCollectorSubmissions({ collectorId: "person" })).toEqual({
      erased: 2,
      hasMore: false,
    });
    expect(await collector.getSubmission(correction.submission.id)).toBeNull();
    expect(await collector.getSubmission(otherForm.submission.id)).toBeNull();
    await expect(collector.submit(originalRequest)).rejects.toMatchObject({
      code: "SUBMISSION_ERASED",
    });
    await expect(collector.submit(correctionRequest)).rejects.toMatchObject({
      code: "SUBMISSION_ERASED",
    });
    expect(await otherCollector.getSubmission(untouched.submission.id)).not.toBeNull();
    expect(await samePersonThere.getSubmission(otherTenantReceipt.submission.id)).not.toBeNull();
  });
});

it("erases only inactive drafts and skips locks without refreshing activity on replay", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, published, service } = await publish(db);
    const collector = forms.forCollector("respondent");
    const request = { ...submit(published.ref, "expired"), intent: "save" } as const;
    const expired = await collector.submit(request);
    const locked = await collector.submit({ ...request, idempotencyKey: "locked" });
    const renewed = await collector.submit({ ...request, idempotencyKey: "renewed" });
    const boundary = await collector.submit({ ...request, idempotencyKey: "boundary" });
    const finalized = await collector.submit(submit(published.ref, "finalized"));
    const foreign = service.forTenant("foreign");
    const foreignForm = await foreign.createForm({ key: "foreign", definition });
    const foreignPublication = await foreign.publish({ form: foreignForm });
    const foreignDraft = await foreign.forCollector("respondent").submit({
      ...request,
      form: foreignPublication.ref,
    });

    await pool.query(`UPDATE ${schema}.submission SET last_saved_at = '2000-01-01T00:00:00Z'`);
    const lastSavedBefore = "2001-01-01T00:00:00.000Z";
    await pool.query(`UPDATE ${schema}.submission SET last_saved_at = $2 WHERE id = $1`, [
      boundary.submission.id,
      lastSavedBefore,
    ]);
    expect((await collector.submit(request)).replayed).toBe(true);
    await collector.submit({
      submission: renewed.submission,
      intent: "save",
      idempotencyKey: "renew",
    });
    const selector = { lastSavedBefore, formId: published.ref.id, limit: 1 };
    await expect(
      forms.eraseAbandonedDrafts({ ...selector, lastSavedBefore: "2001-01-01" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    const otherForm = await forms.createForm({ key: "other-form", definition });
    expect(await forms.eraseAbandonedDrafts({ ...selector, formId: otherForm.id })).toEqual({
      erased: 0,
    });

    const held = await pool.connect();
    try {
      await held.query("BEGIN");
      await held.query(`SELECT id FROM ${schema}.submission WHERE id = $1 FOR UPDATE`, [
        locked.submission.id,
      ]);
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '1s'`);
        const retention = forms.inTransaction(tx);
        expect(await retention.eraseAbandonedDrafts(selector)).toEqual({ erased: 1 });
        expect(await retention.eraseAbandonedDrafts(selector)).toEqual({ erased: 0 });
      });
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }
    expect(await collector.getSubmission(expired.submission.id)).toBeNull();
    await expect(collector.submit(request)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
    expect(await forms.eraseAbandonedDrafts(selector)).toEqual({ erased: 1 });
    expect(await forms.eraseAbandonedDrafts({ lastSavedBefore })).toEqual({ erased: 0 });
    for (const receipt of [renewed, boundary, finalized]) {
      expect(await collector.getSubmission(receipt.submission.id)).not.toBeNull();
    }
    expect(
      await foreign.forCollector("respondent").getSubmission(foreignDraft.submission.id),
    ).not.toBeNull();
  });
});

it("erases the committed score and both receipts when finalization holds the submission lock first", async () => {
  await withSchema("text", async (pool, db) => {
    const entered = barrier();
    const release = barrier();
    const policy = {
      id: "wait-for-erasure",
      version: 1,
      async accept() {
        entered.resolve();
        await release.promise;
      },
    } satisfies AcceptancePolicy<Tx>;
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret, policies: [policy] });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "concurrent-erasure",
      policy: { id: policy.id, version: policy.version },
      definition: {
        formatVersion: 2,
        steps: [{ id: "form", fields: definition.fields }],
        privateScores: [{ id: "points", formula: { op: "value", value: 1 } }],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const creation = { ...submit(published.ref, "create"), intent: "save" } as const;
    const draft = await collector.submit(creation);

    const finalizing = collector.submit({
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "complete",
    });
    await Promise.race([
      entered.promise,
      finalizing.then(() => {
        throw new Error("Expected finalization to enter the policy barrier.");
      }),
    ]);

    const erasing = forms.eraseSubmission(draft.submission.id);
    try {
      await waitForSubmissionLock(pool);
    } finally {
      release.resolve();
      await Promise.all([finalizing, erasing]);
    }

    expect(await erasing).toEqual({ erased: true });
    expect(await forms.getSubmissionForReview(draft.submission.id)).toBeNull();
    expect(
      (await pool.query(`SELECT submission_id FROM ${schema}.submission_score`)).rowCount,
    ).toBe(0);
    const receipts = await pool.query(
      `SELECT key, submission_id, fingerprint, version, status FROM ${schema}.receipt ORDER BY key`,
    );
    expect(receipts.rows).toEqual([
      { key: "complete", submission_id: null, fingerprint: null, version: null, status: null },
      { key: "create", submission_id: null, fingerprint: null, version: null, status: null },
    ]);
    await expect(collector.submit(creation)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
  });
});

it("discards only a collector's current draft and erases its checkpoint and receipt metadata", async () => {
  await withSchema("text", async (_pool, db) => {
    const app = leadQualifier(db, secret, "sales");
    const form = await app.forms.createForm({ key: "discard", definition: leadDefinition });
    const published = await app.forms.publish({ form });
    const collector = app.forms.forCollector("visitor");
    const start = {
      form: published.ref,
      intent: "save",
      checkpointStepId: "contact",
      answers: { email: "alex@example.com" },
      idempotencyKey: "start",
    } as const;
    const draft = await collector.submit(start);
    const edited = await collector.submit({
      submission: draft.submission,
      intent: "save",
      idempotencyKey: "edit",
      changes: { set: { email: "updated@example.com" } },
    });
    await expect(collector.discardDraft(draft.submission)).rejects.toMatchObject({
      code: "STALE_REVISION",
    });
    expect(await app.forms.forCollector("other").discardDraft(edited.submission)).toEqual({
      discarded: false,
    });
    const otherTenant = leadQualifier(db, secret, "another-tenant");
    expect(await otherTenant.forms.forCollector("visitor").discardDraft(edited.submission)).toEqual(
      {
        discarded: false,
      },
    );

    await app.forms.setAcceptance({ form: published.ref, acceptance: "closed" });
    const rollback = new Error("Roll back draft discard");
    await expect(
      db.transaction(async (tx) => {
        const bound = app.forms.inTransaction(tx).forCollector("visitor");
        expect(await bound.discardDraft(edited.submission)).toEqual({ discarded: true });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await app.forms.getCheckpointForReview(draft.submission.id, "contact")).not.toBeNull();
    expect(await collector.discardDraft(edited.submission)).toEqual({ discarded: true });
    expect(await collector.discardDraft(edited.submission)).toEqual({ discarded: false });
    expect(await app.forms.getCheckpointForReview(draft.submission.id, "contact")).toBeNull();
    expect(await collector.getSubmission(draft.submission.id)).toBeNull();
    await expect(collector.submit(start)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
  });
});

it("keeps a finalized submission when finalization locks the draft before discard", async () => {
  await withSchema("text", async (pool, db) => {
    const entered = barrier();
    const release = barrier();
    const { forms, published } = await publish(db, {
      id: "discard-race",
      version: 1,
      async accept() {
        entered.resolve();
        await release.promise;
      },
    });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      ...submit(published.ref, "start"),
      intent: "save",
    });
    const finalizing = collector.submit({
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    });
    await Promise.race([
      entered.promise,
      finalizing.then(() => {
        throw new Error("Expected finalization to enter the policy barrier.");
      }),
    ]);

    const discard = expect(collector.discardDraft(draft.submission)).rejects.toMatchObject({
      code: "STALE_REVISION",
    });
    try {
      await waitForSubmissionLock(pool);
    } finally {
      release.resolve();
      await Promise.all([finalizing, discard]);
    }

    const done = await finalizing;
    await expect(collector.discardDraft(done.submission)).rejects.toMatchObject({
      code: "SUBMISSION_FINALIZED",
    });
    expect(await collector.getSubmission(done.submission.id)).toMatchObject({
      status: "finalized",
      answers: { name: "Alex" },
    });
  });
});

it.each(["reviewer erasure", "collector discard"] as const)(
  "rejects a waiting finalization when %s locks the draft first",
  async (operation) => {
    await withSchema("text", async (pool, db) => {
      const { forms, published } = await publish(db);
      const collector = forms.forCollector("respondent");
      const creation = { ...submit(published.ref, "create"), intent: "save" } as const;
      const draft = await collector.submit(creation);
      const entered = barrier();
      const release = barrier();

      const erasing = db.transaction(async (tx) => {
        const bound = forms.inTransaction(tx);
        if (operation === "reviewer erasure") {
          expect(await bound.eraseSubmission(draft.submission.id)).toEqual({ erased: true });
        } else {
          expect(await bound.forCollector("respondent").discardDraft(draft.submission)).toEqual({
            discarded: true,
          });
        }
        entered.resolve();
        await release.promise;
      });
      await Promise.race([
        entered.promise,
        erasing.then(() => {
          throw new Error("Expected erasure to wait before committing.");
        }),
      ]);

      const finalizing = expect(
        collector.submit({
          submission: draft.submission,
          intent: "finalize",
          idempotencyKey: "complete",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      try {
        await waitForSubmissionLock(pool);
      } finally {
        release.resolve();
        await Promise.all([erasing, finalizing]);
      }

      await expect(collector.submit(creation)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
      expect((await pool.query(`SELECT key FROM ${schema}.receipt ORDER BY key`)).rows).toEqual([
        { key: "create" },
      ]);
    });
  },
);

it("edits repeat items by ID, rolls back an invalid batch, and replays canonical changes", async () => {
  await withSchema("text", async (_pool, db) => {
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "item-edits",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "form",
            fields: [
              { id: "contact", label: "Contact", type: "text", required: true },
              {
                id: "guests",
                label: "Guests",
                type: "repeat",
                maxItems: 5,
                fields: [
                  { id: "name", label: "Name", type: "text", required: true },
                  { id: "meal", label: "Meal", type: "text" },
                  { id: "note", label: "Note", type: "text" },
                ],
              },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: {
        contact: "Alex",
        guests: [
          { id: "first", values: { name: "Sam", meal: "vegetarian" } },
          { id: "second", values: { name: "Jo" } },
        ],
      },
    });

    const target = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    } as const;
    await expect(
      collector.submit({
        ...target,
        changes: {
          items: [
            { op: "remove", group: "guests", itemId: "second" },
            { op: "reorder", group: "guests", itemIds: ["second"] },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ANSWERS" });
    expect((await collector.getSubmission(draft.submission.id))?.ref).toEqual(draft.submission);

    const changes = {
      items: [
        {
          op: "update",
          group: "guests",
          itemId: "first",
          set: { name: "Samuel", note: "A guest" },
          clear: ["meal"],
        },
        { op: "remove", group: "guests", itemId: "second" },
        { op: "append", group: "guests", item: { id: "third", values: { name: "Drew" } } },
        { op: "reorder", group: "guests", itemIds: ["third", "first"] },
      ],
    } as const;
    const receipt = await collector.submit({ ...target, changes });
    expect((await collector.getSubmission(receipt.submission.id))?.answers).toEqual({
      contact: "Alex",
      guests: [
        { id: "third", values: { name: "Drew" } },
        { id: "first", values: { name: "Samuel", note: "A guest" } },
      ],
    });

    const [update, ...otherChanges] = changes.items;
    const replay = await collector.submit({
      ...target,
      changes: {
        items: [
          { ...update, set: { note: "A guest", name: "Samuel" }, items: [] },
          ...otherChanges,
        ],
      },
    });
    expect(replay).toEqual({ ...receipt, replayed: true });
    await expect(
      collector.submit({
        ...target,
        changes: { items: [...changes.items].reverse() },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});

it("edits nested repeat rows by scoped ID in one atomic, replayable submission", async () => {
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "trip",
        fields: [
          {
            id: "travelers",
            label: "Travelers",
            type: "repeat",
            maxItems: 2,
            fields: [
              {
                id: "destinations",
                label: "Destinations",
                type: "repeat",
                maxItems: 3,
                fields: [
                  { id: "city", label: "City", type: "text", required: true },
                  {
                    id: "visits",
                    label: "Visits",
                    type: "repeat",
                    maxItems: 3,
                    fields: [{ id: "venue", label: "Venue", type: "text", required: true }],
                    checks: [
                      {
                        id: "venue_available",
                        fieldId: "venue",
                        when: { source: "parent", field: "city", equals: "Tainan" },
                        assert: { op: "not", condition: { field: "venue", equals: "Closed" } },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  await withSchema("text", async (_pool, db) => {
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const forms = createForms({ store, receiptSecret: secret }).forTenant("org");
    const form = await forms.createForm({ key: "trip", definition });
    const publication = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: publication.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: {
        travelers: ["alex", "jo"].map((id) => ({
          id,
          values: {
            destinations: [
              {
                id: "first",
                values: { city: "Taipei", visits: [{ id: "place", values: { venue: "Park" } }] },
              },
            ],
          },
        })),
      },
    } satisfies SubmitRequestFor<typeof definition>);

    const updateVisit = {
      op: "update",
      group: "visits",
      itemId: "place",
      set: { venue: "Museum" },
    } as const;
    const updateDestination = {
      op: "update",
      group: "destinations",
      itemId: "first",
      set: { city: "Tainan" },
      items: [updateVisit],
    } as const;
    const updateTraveler = {
      op: "update",
      group: "travelers",
      itemId: "alex",
      items: [
        updateDestination,
        {
          op: "append",
          group: "destinations",
          item: { id: "second", values: { city: "Taitung" } },
        },
        { op: "reorder", group: "destinations", itemIds: ["second", "first"] },
      ],
    } as const;
    const command = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
      changes: { items: [updateTraveler] },
    } satisfies SubmitRequestFor<typeof definition>;
    type TravelEdits = NonNullable<
      NonNullable<
        Extract<SubmitRequestFor<typeof definition>, { submission: unknown }>["changes"]
      >["items"]
    >;
    type TravelerUpdate = Extract<TravelEdits[number], { op: "update" }>;
    type DestinationUpdate = Extract<
      NonNullable<TravelerUpdate["items"]>[number],
      { op: "update" }
    >;
    expectTypeOf<DestinationUpdate["group"]>().toEqualTypeOf<"destinations">();
    expectTypeOf<
      NonNullable<DestinationUpdate["items"]>[number]["group"]
    >().toEqualTypeOf<"visits">();

    const badTraveler = {
      ...updateTraveler,
      items: [...updateTraveler.items, { op: "remove", group: "destinations", itemId: "absent" }],
    } as const;
    await expect(
      collector.submit({ ...command, changes: { items: [badTraveler] } }),
    ).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "invalid", path: ["travelers", "alex", "destinations", "absent"] }],
    });
    expect((await collector.getSubmission(draft.submission.id))?.ref).toEqual(draft.submission);

    await expect(
      collector.submit({
        ...command,
        changes: { items: [{ ...updateTraveler, clear: ["destinations"] }] },
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    await expect(
      collector.submit({
        ...command,
        changes: {
          items: [
            { ...updateTraveler, items: Array.from({ length: 50 }, () => updateDestination) },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      collector.submit({
        ...command,
        changes: {
          items: [
            {
              ...updateTraveler,
              items: [
                {
                  ...updateDestination,
                  items: [{ ...updateVisit, items: [updateVisit] }],
                },
              ],
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    const closedVisit = { ...updateVisit, set: { venue: "Closed" } };
    const closedDestination = { ...updateDestination, items: [closedVisit] };
    const closedTrip = { ...updateTraveler, items: [closedDestination] };
    await expect(
      collector.submit({ ...command, changes: { items: [closedTrip] } }),
    ).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [
        {
          code: "check_failed",
          checkId: "venue_available",
          path: ["travelers", "alex", "destinations", "first", "visits", "place", "venue"],
        },
      ],
    });
    expect((await collector.getSubmission(draft.submission.id))?.ref).toEqual(draft.submission);

    const receipt = await collector.submit(command);
    const submission = await collector.getSubmission(receipt.submission.id);
    expect(submission?.answers.travelers).toEqual([
      {
        id: "alex",
        values: {
          destinations: [
            { id: "second", values: { city: "Taitung" } },
            {
              id: "first",
              values: { city: "Tainan", visits: [{ id: "place", values: { venue: "Museum" } }] },
            },
          ],
        },
      },
      {
        id: "jo",
        values: {
          destinations: [
            {
              id: "first",
              values: { city: "Taipei", visits: [{ id: "place", values: { venue: "Park" } }] },
            },
          ],
        },
      },
    ]);
    await expect(collector.submit(command)).resolves.toEqual({ ...receipt, replayed: true });
  });
});

it("shares one 500-answer limit across group replacements and item operations", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const service = createForms({ store, receiptSecret: secret });
    const forms = service.forTenant("org");
    const fields: RepeatChildField[] = Array.from({ length: 10 }, (_, index) => ({
      id: `field-${index}`,
      label: `Field ${index}`,
      type: "number",
    }));
    const form = await forms.createForm({
      key: "budget",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "form",
            fields: [
              { id: "bulk", label: "Bulk", type: "repeat", maxItems: 49, fields },
              { id: "target", label: "Target", type: "repeat", maxItems: 1, fields },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      answers: {},
      intent: "save",
      idempotencyKey: "start",
    });

    const values = Object.fromEntries(fields.map((field) => [field.id, 1]));
    const bulk = Array.from({ length: 49 }, (_, index) => ({ id: `item-${index}`, values }));
    const append = { op: "append", group: "target", item: { id: "first", values } } as const;
    const request = {
      submission: draft.submission,
      intent: "save",
      idempotencyKey: "edit",
    } as const;
    await expect(
      collector.submit({
        ...request,
        changes: {
          set: { bulk },
          items: [
            append,
            { op: "update", group: "target", itemId: "first", set: { "field-0": 2 } },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ANSWERS", message: "Too many submitted answers." });

    await expect(
      collector.submit({ ...request, changes: { set: { bulk }, items: [append] } }),
    ).resolves.toMatchObject({ status: "draft", replayed: false });
  });
});

it("persists nested repeat edits and keeps their retries independent of object key order", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const forms = createForms({ store, receiptSecret: secret }).forTenant("org");
    const form = await forms.createForm({
      key: "travelers",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "intake",
            fields: [
              {
                id: "travelers",
                label: "Travelers",
                type: "repeat",
                maxItems: 5,
                fields: [
                  {
                    id: "destinations",
                    label: "Destinations",
                    type: "repeat",
                    minItems: 1,
                    maxItems: 5,
                    fields: [
                      { type: "text", id: "city", label: "City", required: true },
                      { type: "number", id: "days", label: "Days", required: true },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: { travelers: [{ id: "one", values: {} }] },
    });
    const finish = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    } as const;
    const edit = {
      op: "update",
      group: "travelers",
      itemId: "one",
    } as const;

    await expect(
      collector.submit({
        ...finish,
        changes: {
          items: [{ ...edit, set: { destinations: [{ id: "visit", values: { days: 2 } }] } }],
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "required", path: ["travelers", "one", "destinations", "visit", "city"] }],
    });

    const destinations = [{ id: "visit", values: { city: "Taipei", days: 2 } }];
    const receipt = await collector.submit({
      ...finish,
      changes: { items: [{ ...edit, set: { destinations } }] },
    });
    expect((await collector.getSubmission(receipt.submission.id))?.answers).toEqual({
      travelers: [{ id: "one", values: { destinations } }],
    });
    const replay = await collector.submit({
      ...finish,
      changes: {
        items: [
          {
            ...edit,
            set: { destinations: [{ id: "visit", values: { days: 2, city: "Taipei" } }] },
          },
        ],
      },
    });
    expect(replay).toEqual({ ...receipt, replayed: true });
  });
});

it("pins custom field versions and preserves historical reads and retries without the extension", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const options = { store, receiptSecret: secret };
    const tenant = createForms({
      ...options,
      customFields: [
        {
          id: "coordinate",
          version: 1,
          validateConfig: (config) => config === "decimal",
          normalize({ value }) {
            if (typeof value !== "string" || !/^\s*-?\d+(\.\d+)?\s*$/.test(value))
              return { ok: false };
            return { ok: true, value: value.trim() };
          },
        },
      ],
    }).forTenant("org");
    const form = await tenant.createForm({
      key: "map",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "intake",
            fields: [
              {
                id: "places",
                label: "Places",
                type: "repeat",
                required: true,
                maxItems: 2,
                fields: [
                  {
                    id: "latitude",
                    label: "Latitude",
                    type: "custom",
                    extension: "coordinate",
                    version: 1,
                    config: "decimal",
                    required: true,
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const unavailable = createForms(options).forTenant("org");
    await expect(unavailable.publish({ form })).rejects.toMatchObject({
      code: "UNSUPPORTED_DEFINITION",
    });

    const published = await tenant.publish({ form });
    const collector = tenant.forCollector("respondent");
    const target = { form: published.ref, idempotencyKey: "finish", intent: "finalize" } as const;
    const invalid = { type: "custom", value: "unknown" } as const;
    await expect(
      collector.submit({
        ...target,
        answers: { places: [{ id: "one", values: { latitude: invalid } }] },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "invalid_custom_value", path: ["places", "one", "latitude"] }],
    });

    const latitude = { type: "custom", value: " 25.0 " } as const;
    const request = { ...target, answers: { places: [{ id: "one", values: { latitude } }] } };
    const receipt = await collector.submit(request);

    expect(await unavailable.getRespondentDefinition(published.ref)).toEqual(published);
    expect((await unavailable.getSubmissionForReview(receipt.submission.id))?.answers).toEqual({
      places: [{ id: "one", values: { latitude: { type: "custom", value: "25.0" } } }],
    });

    const withoutExtension = unavailable.forCollector("respondent");
    await expect(withoutExtension.getProgress(receipt.submission.id)).rejects.toMatchObject({
      code: "UNSUPPORTED_DEFINITION",
    });
    await expect(withoutExtension.submit(request)).resolves.toEqual({ ...receipt, replayed: true });
    await expect(
      withoutExtension.submit({ ...request, idempotencyKey: "new" }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_DEFINITION",
    });
  });
});

it("keeps the registered acceptance callback and version pinned after mutation", async () => {
  await withSchema("text", async (pool) => {
    const db = drizzle(pool);
    const accepted: number[] = [];
    const policy = {
      id: "acceptance",
      version: 1,
      async accept() {
        accepted.push(this.version);
      },
    };
    const { forms, published } = await publish(db, policy);
    policy.version = 2;
    policy.accept = async () => {
      throw new Error("The replacement callback must not run.");
    };

    const receipt = await forms.forCollector("original").submit({
      form: published.ref,
      answers: { name: "Sam" },
      intent: "finalize",
      idempotencyKey: "first",
    });

    expect(receipt.status).toBe("finalized");
    expect(accepted).toEqual([1]);
  });
});

it("serializes one-response policy across revisions and allows an amendment", async () => {
  await withSchema("text", async (pool, db) => {
    const entered = barrier();
    const release = barrier();
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const accepted: string[] = [];
    const policy = createSingleResponsePolicy({
      store,
      id: "single-response",
      version: 1,
      async accept({ collectorId, submission }) {
        if (submission.answers.name === "Refuse") throw new AcceptanceRefused("APP_REFUSED");
        if (submission.answers.name === "Winner") {
          entered.resolve();
          await release.promise;
        }
        accepted.push(collectorId);
      },
    });
    const service = createForms({ store, receiptSecret: secret, policies: [policy] });
    const forms = service.forTenant("org");
    const form = await forms.createForm({ key: "survey", definition, policy });
    const first = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({ ...submit(first.ref, "draft"), intent: "save" });
    const edited = await forms.updateDefinition({ form, definition });
    const latest = await forms.publish({ form: edited });
    const request = { ...submit(latest.ref, "first-response"), answers: { name: "Winner" } };
    const winning = collector.submit(request);
    await Promise.race([
      entered.promise,
      winning.then(() => {
        throw new Error("Expected the winner to hold the policy lock.");
      }),
    ]);

    const competing = expect(
      collector.submit({
        submission: draft.submission,
        intent: "finalize",
        idempotencyKey: "different-key",
      }),
    ).rejects.toMatchObject({ code: "ACCEPTANCE_REFUSED", reason: "RESPONSE_ALREADY_FINALIZED" });
    try {
      await expect
        .poll(
          async () => {
            const rows = await pool.query(`
          SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock'
            AND (
              position('INSERT INTO "${schema}".submission' in query) > 0
              OR position('UPDATE "${schema}".submission' in query) > 0
              OR position('pg_advisory_xact_lock' in query) > 0
            )
        `);
            return rows.rowCount;
          },
          { timeout: 2_000 },
        )
        .toBe(1);
    } finally {
      release.resolve();
      await Promise.all([winning, competing]);
    }

    const receipt = await winning;
    expect(accepted).toEqual(["respondent"]);
    expect(await collector.submit(request)).toEqual({ ...receipt, replayed: true });
    expect((await collector.getSubmission(draft.submission.id))?.ref).toEqual(draft.submission);
    const amendment = await collector.submit({
      ...submit(latest.ref, "amendment"),
      amendsSubmissionId: receipt.submission.id,
    });
    expect(await forms.getSubmissionLineageForReview(amendment.submission.id)).toMatchObject({
      previousSubmissionId: receipt.submission.id,
    });
    await expect(collector.submit(submit(latest.ref, "new-chain"))).rejects.toMatchObject({
      code: "ACCEPTANCE_REFUSED",
      reason: "RESPONSE_ALREADY_FINALIZED",
    });
    const other = forms.forCollector("another");
    await expect(
      other.submit({
        ...submit(latest.ref, "refused"),
        answers: { name: "Refuse" },
      }),
    ).rejects.toMatchObject({ code: "ACCEPTANCE_REFUSED", reason: "APP_REFUSED" });
    const another = await other.submit(submit(latest.ref, "first-response"));
    expect(another.status).toBe("finalized");
  });
});

it("serializes the last collector slot across revisions and releases it on erasure", async () => {
  await withSchema("text", async (pool, db) => {
    const entered = barrier();
    const release = barrier();
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const policy = createCollectorCapacityPolicy({
      store,
      id: "capacity",
      version: 1,
      maxCollectors: 1,
      async accept({ submission }) {
        if (submission.answers.name === "Winner") {
          entered.resolve();
          await release.promise;
        }
      },
    });
    const forms = createForms({ store, receiptSecret: secret, policies: [policy] }).forTenant(
      "org",
    );
    const form = await forms.createForm({ key: "event", definition, policy });
    const first = await forms.publish({ form });
    const waiter = forms.forCollector("waiter");
    const draft = await waiter.submit({ ...submit(first.ref, "draft"), intent: "save" });
    const edit = await forms.updateDefinition({ form, definition });
    const latest = await forms.publish({ form: edit });
    const collector = forms.forCollector("winner");
    const request = { ...submit(latest.ref, "register"), answers: { name: "Winner" } };
    const winning = collector.submit(request);
    await Promise.race([
      entered.promise,
      winning.then(() => {
        throw new Error("Expected the winner to hold the capacity lock.");
      }),
    ]);

    const finalizeDraft = {
      submission: draft.submission,
      intent: "finalize" as const,
      idempotencyKey: "take-last-place",
    };
    const competing = expect(waiter.submit(finalizeDraft)).rejects.toMatchObject({
      code: "ACCEPTANCE_REFUSED",
      reason: "COLLECTION_CAPACITY_REACHED",
    });
    try {
      await expect
        .poll(
          async () => {
            const rows = await pool.query(`
              SELECT 1 FROM pg_stat_activity
              WHERE wait_event_type = 'Lock'
                AND (
                  position('INSERT INTO "${schema}".submission' in query) > 0
                  OR position('UPDATE "${schema}".submission' in query) > 0
                  OR position('pg_advisory_xact_lock' in query) > 0
                )
            `);
            return rows.rowCount;
          },
          { timeout: 2_000 },
        )
        .toBe(1);
    } finally {
      release.resolve();
      await Promise.all([winning, competing]);
    }

    const receipt = await winning;
    expect(await collector.submit(request)).toEqual({ ...receipt, replayed: true });
    expect((await waiter.getSubmission(draft.submission.id))?.ref).toEqual(draft.submission);

    const amendment = await collector.submit({
      ...submit(latest.ref, "amend"),
      amendsSubmissionId: receipt.submission.id,
    });
    const another = await collector.submit(submit(latest.ref, "second-response"));
    await forms.eraseSubmission(receipt.submission.id);
    await forms.eraseSubmission(amendment.submission.id);
    await expect(waiter.submit(finalizeDraft)).rejects.toMatchObject({
      reason: "COLLECTION_CAPACITY_REACHED",
    });
    await forms.eraseSubmission(another.submission.id);
    expect((await waiter.submit(finalizeDraft)).status).toBe("finalized");
  });
});

it("allows uncapped collectors on independent occupancy shards to finalize concurrently", async () => {
  await withSchema("text", async (pool, db) => {
    const { published, service } = await publish(db);
    const shards = await pool.query<{ collector: string }>(`
      SELECT n::text AS collector FROM generate_series(1, 64) n
      WHERE (hashtextextended(n::text, 0) & 63) <> (hashtextextended('first', 0) & 63)
      LIMIT 1
    `);
    const collector = shards.rows[0]!.collector;
    const ready = barrier();
    const release = barrier();
    const first = db.transaction(async (tx) => {
      await service
        .forTenant("org_1")
        .inTransaction(tx)
        .forCollector("first")
        .submit(submit(published.ref, "first"));
      ready.resolve();
      await release.promise;
    });
    try {
      await Promise.race([ready.promise, first]);
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
        await expect(
          service
            .forTenant("org_1")
            .inTransaction(tx)
            .forCollector(collector)
            .submit(submit(published.ref, "second")),
        ).resolves.toMatchObject({ status: "finalized" });
      });
    } finally {
      release.resolve();
      await first;
    }
    expect(
      (await pool.query(`SELECT sum(collectors)::text AS total FROM ${schema}.form_occupancy`))
        .rows,
    ).toEqual([{ total: "2" }]);
  });
});

it("refuses single-response writes at an incompatible isolation level", async () => {
  await withSchema("text", async (_pool, db) => {
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const policy = createSingleResponsePolicy({ store, id: "single-response", version: 1 });
    const forms = createForms({ store, receiptSecret: secret, policies: [policy] }).forTenant(
      "org",
    );
    const form = await forms.createForm({ key: "survey", definition, policy });
    const publication = await forms.publish({ form });
    const request = submit(publication.ref, "submit");
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
      const collector = forms.inTransaction(tx).forCollector("respondent");
      await expect(collector.submit(request)).rejects.toMatchObject({
        code: "UNSUPPORTED_TRANSACTION_ISOLATION",
      });
    });
    expect(await forms.forCollector("respondent").submit(request)).toMatchObject({
      replayed: false,
      status: "finalized",
    });
  });
});

it("lists editable forms and reloads a stale edit without crossing tenant boundaries", async () => {
  await withSchema("text", async (pool, db) => {
    const { service, forms, form, published } = await publish(db);
    const otherTenant = service.forTenant("org_2");
    await otherTenant.createForm({ key: "alpha", definition });
    const unpublished = await forms.createForm({ key: "zebra", definition });
    const updatedDefinition: Definition = {
      formatVersion: 2,
      steps: [{ id: "intake", fields: [{ id: "name", type: "text", label: "Full name" }] }],
      privateScores: [{ id: "priority", formula: { op: "value", value: 2 } }],
    };
    const updated = await forms.updateDefinition({ form, definition: updatedDefinition });
    await expect(forms.updateDefinition({ form, definition })).rejects.toMatchObject({
      code: "STALE_REVISION",
    });

    const editable = await forms.getEditableForm(form.id);
    expect(editable).toMatchObject({
      ref: updated,
      key: "registrations",
      publishedRef: published.ref,
      definition: { privateScores: updatedDefinition.privateScores },
    });
    expect((await forms.getPublishedForm("registrations"))?.definition).toEqual(
      published.definition,
    );
    expect(await otherTenant.getEditableForm(form.id)).toBeNull();

    const first = await forms.listForms({ limit: 1 });
    expect(first).toEqual({
      items: [{ ref: updated, key: "registrations", publishedRef: published.ref }],
      nextCursor: "registrations",
    });
    expect(await forms.listForms({ limit: 1, cursor: "registrations" })).toEqual({
      items: [{ ref: unpublished, key: "zebra", publishedRef: null }],
      nextCursor: null,
    });
    await expect(forms.listForms({ limit: 101 })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
  });
});

it("atomically cuts over every earlier revision and preserves publication replay", async () => {
  await withSchema("text", async (pool, db) => {
    const entered = barrier();
    const release = barrier();
    const policy = {
      id: "hold-old-revision",
      version: 1,
      async accept({ submission }) {
        if (submission.answers.name === "In flight") {
          entered.resolve();
          await release.promise;
        }
      },
    } satisfies AcceptancePolicy<Tx>;
    const { forms, form, published: first, service } = await publish(db, policy);
    const secondEdit = await forms.updateDefinition({ form, definition });
    const second = await forms.publish({ form: secondEdit, previousAcceptance: "open" });
    const collector = forms.forCollector("respondent");
    const saved = await collector.submit({ ...submit(second.ref, "saved"), intent: "save" });
    await forms.setAcceptance({ form: second.ref, acceptance: "closing" });

    const otherTenant = service.forTenant("other");
    const unrelatedForm = await otherTenant.createForm({ key: "registrations", definition });
    const unrelated = await otherTenant.publish({ form: unrelatedForm });
    const thirdEdit = await forms.updateDefinition({ form: secondEdit, definition });
    const cutover = { form: thirdEdit, closeEarlierRevisions: true };

    await expect(forms.publish({ ...cutover, previousAcceptance: "open" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(
      db.transaction(async (tx) => {
        await forms.inTransaction(tx).publish(cutover);
        throw new Error("Abort cutover");
      }),
    ).rejects.toThrow("Abort cutover");
    expect(await forms.getPublishedForm("registrations")).toMatchObject({ ref: second.ref });
    expect(await forms.getRespondentDefinition(first.ref)).toMatchObject({ acceptance: "open" });
    expect(await forms.getRespondentDefinition(second.ref)).toMatchObject({
      acceptance: "closing",
    });

    const inFlight = { ...submit(first.ref, "in-flight"), answers: { name: "In flight" } };
    const completing = collector.submit(inFlight);
    await Promise.race([
      entered.promise,
      completing.then(() => {
        throw new Error("Finalization finished before entering the policy.");
      }),
    ]);

    const publishing = forms.publish(cutover);
    try {
      await expect
        .poll(
          async () => {
            const result = await pool.query(`
            SELECT 1 FROM pg_stat_activity
            WHERE wait_event_type = 'Lock'
              AND position('UPDATE "${schema}".collection' in query) > 0
          `);
            return result.rowCount;
          },
          { timeout: 2_000 },
        )
        .toBe(1);
      expect(await forms.getPublishedForm("registrations")).toMatchObject({ ref: second.ref });
      const duringCutover = await forms.listRevisions({ formId: form.id });
      expect(duringCutover.items.map((revision) => revision.acceptance)).toEqual([
        "closing",
        "open",
      ]);
    } finally {
      release.resolve();
      await Promise.all([completing, publishing]);
    }

    const third = await publishing;
    const afterCutover = await forms.listRevisions({ formId: form.id });
    expect(afterCutover.items.map((revision) => revision.acceptance)).toEqual([
      "open",
      "closed",
      "closed",
    ]);
    expect(await otherTenant.getRespondentDefinition(unrelated.ref)).toMatchObject({
      acceptance: "open",
    });
    expect(await collector.submit(inFlight)).toEqual({ ...(await completing), replayed: true });
    await expect(collector.submit(submit(first.ref, "too-late"))).rejects.toMatchObject({
      code: "COLLECTION_CLOSED",
    });
    expect((await collector.getSubmission(saved.submission.id))?.status).toBe("draft");
    await expect(
      collector.submit({
        submission: saved.submission,
        intent: "finalize",
        idempotencyKey: "closed-draft",
      }),
    ).rejects.toMatchObject({ code: "COLLECTION_CLOSED" });
    expect(await collector.submit(submit(third.ref, "after-cutover"))).toMatchObject({
      status: "finalized",
    });

    expect(await forms.publish({ ...cutover, previousAcceptance: "closed" })).toEqual(third);
    await expect(
      forms.publish({ form: thirdEdit, previousAcceptance: "closed" }),
    ).rejects.toMatchObject({ code: "PUBLICATION_CONFLICT" });
  });
});

it("edits policy bindings without changing the rules for drafts on published revisions", async () => {
  await withSchema("text", async (_pool, db) => {
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const accepted: number[] = [];
    function policyFor(version: number): AcceptancePolicy<Tx> {
      return {
        id: "intake",
        version,
        async accept() {
          accepted.push(version);
        },
      };
    }

    const firstPolicy = policyFor(1);
    const nextPolicy = policyFor(2);
    const service = createForms({
      store,
      receiptSecret: secret,
      policies: [firstPolicy, nextPolicy],
    });
    const forms = service.forTenant("org");
    const form = await forms.createForm({ key: "intake", definition, policy: firstPolicy });
    const first = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({ ...submit(first.ref, "draft"), intent: "save" });

    await expect(
      forms.updateDefinition({ form, definition, policy: { id: "intake", version: 3 } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_POLICY" });
    await expect(
      service.forTenant("other").updateDefinition({ form, definition, policy: null }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const edited = await forms.updateDefinition({ form, definition, policy: nextPolicy });
    await expect(forms.updateDefinition({ form, definition, policy: null })).rejects.toMatchObject({
      code: "STALE_REVISION",
    });
    const ordinaryEdit = await forms.updateDefinition({ form: edited, definition });
    expect(await forms.getEditableForm(form.id)).toMatchObject({
      ref: ordinaryEdit,
      policy: { id: nextPolicy.id, version: nextPolicy.version },
    });
    const second = await forms.publish({ form: ordinaryEdit });

    const finishDraft = {
      submission: draft.submission,
      intent: "finalize" as const,
      idempotencyKey: "finish-draft",
    };
    const receipt = await collector.submit(finishDraft);
    expect(await collector.submit(finishDraft)).toEqual({ ...receipt, replayed: true });
    await collector.submit(submit(second.ref, "second"));
    expect(accepted).toEqual([1, 2]);

    const cleared = await forms.updateDefinition({ form: ordinaryEdit, definition, policy: null });
    expect(await forms.getEditableForm(form.id)).toMatchObject({ ref: cleared, policy: null });
    const third = await forms.publish({ form: cleared });
    expect((await collector.submit(submit(third.ref, "third"))).status).toBe("finalized");
    expect(accepted).toEqual([1, 2]);
  });
});

it("replays publication, safely supersedes earlier revisions, and pages revision history", async () => {
  await withSchema("text", async (_pool, db) => {
    const { service, forms, form, published } = await publish(db);
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      ...submit(published.ref, "start"),
      intent: "save",
    });
    const edited = await forms.updateDefinition({ form, definition });

    const [second, concurrentReplay] = await Promise.all([
      forms.publish({ form: edited }),
      forms.publish({ form: edited }),
    ]);
    expect(concurrentReplay).toEqual(second);
    await expect(forms.publish({ form: edited, previousAcceptance: "open" })).rejects.toMatchObject(
      {
        code: "PUBLICATION_CONFLICT",
      },
    );
    await expect(collector.submit(submit(published.ref, "fresh"))).rejects.toMatchObject({
      code: "COLLECTION_CLOSED",
    });
    expect(
      await collector.submit({
        submission: draft.submission,
        intent: "finalize",
        idempotencyKey: "finish",
      }),
    ).toMatchObject({ status: "finalized" });
    expect(await forms.publish({ form })).toMatchObject({
      ref: published.ref,
      acceptance: "closing",
    });

    await forms.setAcceptance({ form: second.ref, acceptance: "closed" });
    const thirdEdit = await forms.updateDefinition({ form: edited, definition });
    const third = await forms.publish({ form: thirdEdit });
    expect(await forms.getRespondentDefinition(second.ref)).toMatchObject({ acceptance: "closed" });

    const firstPage = await forms.listRevisions({ formId: form.id, limit: 2 });
    expect(firstPage.items).toMatchObject([
      { ref: third.ref, editableVersion: 3, publishedAt: expect.any(String), acceptance: "open" },
      {
        ref: second.ref,
        editableVersion: 2,
        publishedAt: expect.any(String),
        acceptance: "closed",
      },
    ]);
    if (!firstPage.nextCursor) throw new Error("Expected another revision history page.");

    expect(
      await forms.listRevisions({ formId: form.id, cursor: firstPage.nextCursor }),
    ).toMatchObject({
      items: [{ ref: published.ref, editableVersion: 1, acceptance: "closing" }],
      nextCursor: null,
    });
    expect(await service.forTenant("other").listRevisions({ formId: form.id })).toEqual({
      items: [],
      nextCursor: null,
    });
  });
});

it("round-trips a decimal draft and finalizes according to an exact range rule", async () => {
  await withSchema("text", async (_pool, db) => {
    const service = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "product-intake",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "terms",
            fields: [
              { id: "notional", type: "decimal", label: "Notional", precision: 24, scale: 4 },
              {
                id: "adjusted",
                type: "calculated_decimal",
                label: "Adjusted notional",
                precision: 24,
                scale: 4,
                formula: {
                  op: "add",
                  left: { op: "field", field: "notional" },
                  right: { op: "value", value: "0.0001" },
                },
              },
              {
                id: "notes",
                type: "text",
                label: "Notes",
                requiredWhen: { op: "gt", field: "adjusted", value: "9007199254740993.0001" },
              },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({
      form: published.ref,
      answers: { notional: "9007199254740993.0001" },
      intent: "save",
      idempotencyKey: "draft",
    });
    expect(await collector.getProgress(draft.submission.id)).toMatchObject({
      decimalCalculations: { adjusted: "9007199254740993.0002" },
    });
    const finish = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    } as const;
    await expect(collector.submit(finish)).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "required", path: ["notes"] }],
    });
    const receipt = await collector.submit({
      ...finish,
      changes: { set: { notional: "9007199254740993" } },
    });
    expect((await collector.getSubmission(receipt.submission.id))?.answers).toEqual({
      notional: "9007199254740993.0000",
      adjusted: "9007199254740993.0001",
    });
  });
});

it("validates receipt TTL and cleans up only expired keys in bounded tenant-scoped batches", async () => {
  await withSchema("text", async (pool, db) => {
    const { service, forms, published } = await publish(db);
    const other = service.forTenant("other");
    const otherForm = await other.createForm({ key: "other", definition });
    const otherVersion = await other.publish({ form: otherForm });

    const collector = forms.forCollector("respondent");
    const tombstone = await collector.submit(submit(published.ref, "erased"));
    await forms.eraseSubmission(tombstone.submission.id);
    await collector.submit(submit(published.ref, "old"));
    const active = await collector.submit(submit(published.ref, "active"));
    await other.forCollector("respondent").submit(submit(otherVersion.ref, "other"));
    await pool.query(
      `UPDATE ${schema}.receipt SET expires_at = statement_timestamp() - interval '1 second' WHERE key <> 'active'`,
    );

    await expect(forms.deleteExpiredReceipts({ limit: 1_001 })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT key FROM ${schemaSql}.receipt
        WHERE tenant_id = 'org_1' AND key = 'erased'
        FOR UPDATE
      `);
      expect(await forms.deleteExpiredReceipts({ limit: 1 })).toEqual({ deleted: 1 });
      expect(await forms.deleteExpiredReceipts()).toEqual({ deleted: 0 });
    });
    expect(await forms.deleteExpiredReceipts()).toEqual({ deleted: 1 });
    expect(await forms.deleteExpiredReceipts()).toEqual({ deleted: 0 });
    expect(await other.deleteExpiredReceipts()).toEqual({ deleted: 1 });
    expect(await collector.submit(submit(published.ref, "active"))).toEqual({
      ...active,
      replayed: true,
    });

    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    expect(() =>
      createForms({ store, receiptSecret: secret, receiptSeconds: Number.MAX_SAFE_INTEGER }),
    ).toThrow(TypeError);
  });
});

it("requires checked consent only when the consent field is on the active path", async () => {
  await withSchema("text", async (_pool, db) => {
    const service = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "consent",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "start",
            fields: [
              { id: "marketing", type: "boolean", label: "Marketing" },
              {
                id: "consent",
                type: "boolean",
                label: "Consent",
                constraints: { mustBeTrue: true },
                visibleWhen: { field: "marketing", equals: true },
              },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const input = { form: published.ref, intent: "finalize", idempotencyKey: "agree" } as const;
    await expect(
      collector.submit({ ...input, answers: { marketing: true, consent: false } }),
    ).rejects.toMatchObject({ issues: [{ code: "must_be_true", path: ["consent"] }] });
    await expect(
      collector.submit({ ...input, answers: { marketing: true } }),
    ).rejects.toMatchObject({ issues: [{ code: "required", path: ["consent"] }] });
    expect(
      await collector.submit({ ...input, answers: { marketing: true, consent: true } }),
    ).toMatchObject({ status: "finalized" });
    expect(
      await collector.submit({
        ...input,
        idempotencyKey: "skip",
        answers: { marketing: false },
      }),
    ).toMatchObject({ status: "finalized" });
  });
});

it("round-trips multi-choice answers within repeats and replays reordered selections", async () => {
  await withSchema("text", async (_pool, db) => {
    const forms = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    }).forTenant("org");
    const form = await forms.createForm({
      key: "workshop",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "registration",
            fields: [
              {
                type: "repeat",
                id: "guests",
                label: "Guests",
                maxItems: 2,
                fields: [
                  {
                    type: "multi_choice",
                    id: "topics",
                    label: "Topics",
                    required: true,
                    options: [
                      { id: "red", label: "Red" },
                      { id: "blue", label: "Blue" },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const input = {
      form: published.ref,
      intent: "finalize",
      idempotencyKey: "submit",
      answers: { guests: [{ id: "a", values: { topics: ["red", "blue"] } }] },
    } as const;
    const receipt = await collector.submit(input);
    expect((await collector.getSubmission(receipt.submission.id))?.answers).toEqual({
      guests: [{ id: "a", values: { topics: ["blue", "red"] } }],
    });
    const replay = await collector.submit({
      ...input,
      answers: { guests: [{ id: "a", values: { topics: ["blue", "red"] } }] },
    });
    expect(replay).toEqual({ ...receipt, replayed: true });
  });
});

it("retains hidden nested answers in drafts and drops them when finalizing", async () => {
  await withSchema("text", async (_pool, db) => {
    const forms = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    }).forTenant("org");
    const form = await forms.createForm({
      key: "attendees",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "intake",
            fields: [
              {
                type: "repeat",
                id: "guests",
                label: "Guests",
                maxItems: 2,
                fields: [
                  { type: "boolean", id: "staying", label: "Staying overnight" },
                  {
                    type: "repeat",
                    id: "rooms",
                    label: "Rooms",
                    maxItems: 2,
                    visibleWhen: { field: "staying", equals: true },
                    requiredWhen: { field: "staying", equals: true },
                    fields: [
                      { type: "boolean", id: "accessible", label: "Accessible" },
                      {
                        type: "text",
                        id: "needs",
                        label: "Needs",
                        visibleWhen: { field: "accessible", equals: true },
                        requiredWhen: { field: "accessible", equals: true },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    const publication = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const rooms = [
      { id: "suite", values: { accessible: false, needs: "Retained during the draft" } },
    ];
    const started = await collector.submit({
      form: publication.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: { guests: [{ id: "person", values: { staying: false, rooms } }] },
    });
    const startedAnswer = (await collector.getSubmission(started.submission.id))?.answers;
    expect(startedAnswer).toEqual({
      guests: [{ id: "person", values: { staying: false, rooms } }],
    });
    const final = await collector.submit({
      submission: started.submission,
      intent: "finalize",
      idempotencyKey: "finish",
      changes: {
        items: [{ op: "update", group: "guests", itemId: "person", set: { staying: true } }],
      },
    });
    expect((await collector.getSubmission(final.submission.id))?.answers).toEqual({
      guests: [
        {
          id: "person",
          values: { staying: true, rooms: [{ id: "suite", values: { accessible: false } }] },
        },
      ],
    });
  });
});

it("previews proposed new and draft answers against the pinned revision without writing", async () => {
  await withSchema("text", async (_pool, db) => {
    const accept = vi.fn();
    const forms = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
      policies: [{ id: "review", version: 1, accept }],
    }).forTenant("org");
    const definition = defineForm({
      formatVersion: 2,
      context: [{ id: "business", type: "boolean", label: "Business", required: true }],
      steps: [
        {
          id: "contact",
          fields: [
            {
              id: "email",
              type: "email",
              label: "Work email",
              requiredWhen: { source: "context", field: "business", equals: true },
            },
          ],
        },
        {
          id: "details",
          fields: [
            {
              id: "guests",
              type: "repeat",
              label: "Guests",
              required: true,
              maxItems: 2,
              fields: [{ id: "name", type: "text", label: "Name", required: true }],
            },
          ],
        },
      ],
    });
    const form = await forms.createForm({
      key: "preview",
      definition,
      policy: { id: "review", version: 1 },
    });
    const publication = await forms.publish({ form });
    const collector = forms.forCollector("reader");
    const start = { context: { business: true } };
    type Preview = PreviewProgressRequestFor<typeof definition>;
    expectTypeOf<Preview>().toMatchTypeOf<PreviewProgressRequest>();

    const candidate = { form: publication.ref, answers: {} } satisfies Preview;
    await expect(collector.previewProgress(candidate)).rejects.toMatchObject({
      code: "INVALID_CONTEXT",
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION READ ONLY`);
      const view = await forms
        .inTransaction(tx)
        .forCollector("reader")
        .previewProgress(candidate, start);
      expect(view).toMatchObject({
        form: publication.ref,
        complete: false,
        canSave: true,
        draftIssues: [],
        steps: [
          { id: "contact", complete: false, issues: [{ code: "required", path: ["email"] }] },
          { id: "details", complete: false, issues: [{ code: "required", path: ["guests"] }] },
        ],
      });
      expect(view).not.toHaveProperty("submission");
      expect(view).not.toHaveProperty("context");
      expect(view).not.toHaveProperty("branchTrace");
    });

    const draft = await collector.submit(
      { ...candidate, intent: "save", idempotencyKey: "draft" },
      start,
    );
    const proposed = {
      submission: draft.submission,
      changes: {
        set: { email: "alex@example.com" },
        items: [
          { op: "append", group: "guests", item: { id: "primary", values: { name: "Alex" } } },
        ],
      },
    } satisfies Preview;
    await expect(forms.forCollector("other").previewProgress(proposed)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(collector.previewProgress(proposed, start)).rejects.toMatchObject({
      code: "INVALID_CONTEXT",
    });

    const staleField = {
      ...proposed,
      changes: { ...proposed.changes, set: { ...proposed.changes.set, removedQuestion: "old" } },
    };
    const draftIssues = [{ code: "unknown_field", path: ["removedQuestion"] }];
    expect(await collector.previewProgress(staleField)).toMatchObject({
      complete: false,
      canSave: false,
      draftIssues,
      steps: [
        { id: "contact", complete: true },
        { id: "details", complete: true },
      ],
    });
    await expect(
      collector.submit({ ...staleField, intent: "save", idempotencyKey: "edit" }),
    ).rejects.toMatchObject({ code: "INVALID_ANSWERS", issues: draftIssues });

    await forms.setAcceptance({ form: publication.ref, acceptance: "closing" });
    await expect(collector.previewProgress(candidate, start)).rejects.toMatchObject({
      code: "COLLECTION_CLOSED",
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION READ ONLY`);
      const view = await forms.inTransaction(tx).forCollector("reader").previewProgress(proposed);
      expect(view).toMatchObject({
        submission: draft.submission,
        form: publication.ref,
        complete: true,
        canSave: true,
        draftIssues: [],
        steps: [
          { id: "contact", complete: true },
          {
            id: "details",
            complete: true,
            repeatItems: [{ path: ["guests", "primary"], requiredFieldIds: ["name"] }],
          },
        ],
      });
    });
    expect(await collector.getSubmission(draft.submission.id)).toMatchObject({
      ref: draft.submission,
      answers: {},
    });
    expect(accept).not.toHaveBeenCalled();

    const saved = await collector.submit({ ...proposed, intent: "save", idempotencyKey: "edit" });
    await expect(collector.previewProgress(proposed)).rejects.toMatchObject({
      code: "STALE_REVISION",
    });
    expect(await collector.getProgress(saved.submission.id)).toMatchObject({ complete: true });
  });
});

it("pins trusted context across draft edits and keeps it out of respondent reads", async () => {
  await withSchema("text", async (_pool, db) => {
    const acceptedContext: unknown[] = [];
    const service = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
      policies: [
        {
          id: "review",
          version: 1,
          async accept({ submission, context }) {
            expect(submission).not.toHaveProperty("context");
            acceptedContext.push(context);
          },
        },
      ],
    });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "lead",
      policy: { id: "review", version: 1 },
      definition: {
        formatVersion: 2,
        context: [{ id: "business", type: "boolean", label: "Business", required: true }],
        steps: [
          {
            id: "start",
            fields: [
              {
                id: "company",
                type: "text",
                label: "Company",
                visibleWhen: { source: "context", field: "business", equals: true },
                requiredWhen: { source: "context", field: "business", equals: true },
              },
              {
                id: "contacts",
                type: "repeat",
                label: "Contacts",
                maxItems: 2,
                fields: [
                  {
                    id: "department",
                    type: "text",
                    label: "Department",
                    requiredWhen: { source: "context", field: "business", equals: true },
                  },
                  {
                    id: "salesArea",
                    type: "text",
                    label: "Sales area",
                    required: true,
                    visibleWhen: { source: "form", field: "company", equals: "Acme" },
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    const publication = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const start = {
      form: publication.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: { contacts: [{ id: "primary", values: {} }] },
    } as const;

    await expect(collector.submit(start)).rejects.toMatchObject({
      code: "INVALID_CONTEXT",
      issues: [{ code: "required", path: ["context", "business"] }],
    });
    const draft = await collector.submit(start, { context: { business: true } });
    await expect(collector.submit(start, { context: { business: false } })).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    await expect(collector.submit(start, { context: { business: true } })).resolves.toEqual({
      ...draft,
      replayed: true,
    });
    expect(await collector.getSubmission(draft.submission.id)).not.toHaveProperty("context");
    const view = await collector.getSubmissionView(draft.submission.id);
    expect(view?.hiddenFields).toEqual({});
    expect(view?.submission).not.toHaveProperty("context");
    const progress = view?.progress;
    expect(progress).toMatchObject({
      complete: false,
      steps: [
        {
          requiredFieldIds: ["company"],
          repeatItems: [
            {
              path: ["contacts", "primary"],
              fieldIds: ["department"],
              requiredFieldIds: ["department"],
            },
          ],
        },
      ],
      issues: [
        { code: "required", path: ["company"] },
        { code: "required", path: ["contacts", "primary", "department"] },
      ],
    });
    expect(progress).not.toHaveProperty("branchTrace");

    const edited = await collector.submit({
      submission: draft.submission,
      intent: "save",
      idempotencyKey: "company",
      changes: { set: { company: "Acme" } },
    });
    const editedView = await collector.getSubmissionView(edited.submission.id);
    expect(editedView?.progress).toMatchObject({
      submission: edited.submission,
      steps: [
        {
          repeatItems: [
            {
              path: ["contacts", "primary"],
              fieldIds: ["department", "salesArea"],
              requiredFieldIds: ["department", "salesArea"],
            },
          ],
        },
      ],
    });

    const finalize = {
      submission: edited.submission,
      intent: "finalize",
      idempotencyKey: "finish",
      changes: {
        items: [
          {
            op: "update",
            group: "contacts",
            itemId: "primary",
            set: { department: "Sales", salesArea: "Asia Pacific" },
          },
        ],
      },
    } as const;
    await expect(
      collector.submit(finalize, { context: { business: false } }),
    ).rejects.toMatchObject({
      code: "INVALID_CONTEXT",
    });
    const receipt = await collector.submit(finalize);
    expect(await collector.getProgress(receipt.submission.id)).toMatchObject({ complete: true });
    expect(await forms.getSubmissionForReview(receipt.submission.id)).toMatchObject({
      answers: { company: "Acme" },
      context: { business: true },
    });
    expect(
      await service.forTenant("other").getSubmissionForReview(receipt.submission.id),
    ).toBeNull();
    expect(acceptedContext).toEqual([{ business: true }]);
  });
});

it("pins a named outcome in finalized submissions and receipts and redacts it on erasure", async () => {
  await withSchema("text", async (pool, db) => {
    const service = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    });
    const forms = service.forTenant("org");
    const definition: FlowDefinition = {
      formatVersion: 2,
      outcomes: [
        { id: "qualified", label: "Qualified" },
        { id: "followup", label: "Follow up" },
      ],
      defaultOutcome: "followup",
      steps: [
        {
          id: "start",
          fields: [{ id: "eligible", type: "boolean", label: "Eligible", required: true }],
          branches: [{ when: { field: "eligible", equals: true }, to: { outcome: "qualified" } }],
        },
      ],
    };
    const form = await forms.createForm({ key: "qualification", definition });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("response");
    const trial = {
      form: published.ref,
      intent: "save",
      idempotencyKey: "draft",
      answers: { eligible: true },
    } as const;
    const draft = await collector.submit(trial);
    expect(draft).not.toHaveProperty("outcomeId");
    expect(await collector.getProgress(draft.submission.id)).toMatchObject({
      outcomeId: "qualified",
    });
    const finish = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    } as const;
    const receipt = await collector.submit(finish);
    expect(receipt).toMatchObject({ status: "finalized", outcomeId: "qualified" });
    expect(await collector.getSubmission(receipt.submission.id)).toMatchObject({
      outcomeId: "qualified",
    });
    expect(await forms.getSubmissionForReview(receipt.submission.id)).toMatchObject({
      outcomeId: "qualified",
    });

    const direct = { ...trial, intent: "finalize", idempotencyKey: "direct" } as const;
    const directReceipt = await collector.submit(direct);
    const edited = await forms.updateDefinition({
      form,
      definition: {
        ...definition,
        steps: definition.steps.map((step) => ({ ...step, branches: [] })),
      },
    });
    await forms.publish({ form: edited, previousAcceptance: "closed" });
    expect(await collector.submit(finish)).toEqual({ ...receipt, replayed: true });
    expect(await collector.submit(direct)).toEqual({ ...directReceipt, replayed: true });

    await forms.eraseSubmission(directReceipt.submission.id);
    const tombstone = await pool.query(
      `SELECT outcome_id FROM ${schema}.receipt WHERE tenant_id = 'org' AND key = 'direct'`,
    );
    expect(tombstone.rows).toEqual([{ outcome_id: null }]);
    await expect(collector.submit(direct)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
  });
});

it("combines reviewer filters, binds cursors, and matches literal text and typed answers", async () => {
  await withSchema("text", async (pool, db) => {
    const service = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    });
    const forms = service.forTenant("org");
    const definition: Definition = {
      formatVersion: 2,
      outcomes: [{ id: "registered", label: "Registered" }],
      defaultOutcome: "registered",
      steps: [
        {
          id: "intake",
          fields: [
            { type: "text", id: "name", label: "Name" },
            { type: "number", id: "seats", label: "Seats" },
            {
              type: "multi_choice",
              id: "topics",
              label: "Topics",
              options: [
                { id: "east", label: "East" },
                { id: "west", label: "West" },
              ],
            },
          ],
        },
      ],
    };
    const form = await forms.createForm({ key: "searchable", definition });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const accepted = [];
    for (const [key, name, seats] of [
      ["first", "North%Team", 2],
      ["second", "NORTH%GROUP", 2],
      ["no-percent", "NorthTeam", 2],
      ["other-seats", "North%Team", 3],
    ] as const) {
      const receipt = await collector.submit({
        form: published.ref,
        idempotencyKey: key,
        intent: "finalize",
        answers: { name, seats, topics: ["east"] },
      });
      if (key === "first" || key === "second") accepted.push(receipt.submission.id);
    }
    await pool.query(`UPDATE ${schema}.submission SET created_at = '2026-01-02T00:00:00Z'`);

    const filters = {
      formId: form.id,
      status: "finalized",
      revisionId: published.ref.revisionId,
      outcomeId: "registered",
      createdFrom: "2026-01-02T00:00:00.000Z",
      createdBefore: "2026-01-03T00:00:00.000Z",
      answers: [
        { fieldId: "name", op: "contains", value: "north%" },
        { fieldId: "topics", op: "includes", value: "east" },
        { fieldId: "seats", op: "equals", value: 2 },
      ],
    } as const;
    const first = await forms.listSubmissionsForReview({ ...filters, limit: 1 });
    expect(first.items).toHaveLength(1);
    const cursor = first.nextCursor;
    if (!cursor) throw new Error("Expected a continuation cursor.");

    expect(cursor.filterKey).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(cursor)).not.toContain("north");
    const second = await forms.listSubmissionsForReview({
      ...filters,
      answers: [...filters.answers].reverse(),
      cursor,
    });
    expect([...first.items, ...second.items].map((item) => item.id).sort()).toEqual(
      accepted.sort(),
    );
    expect(second.nextCursor).toBeNull();
    expect(first.items[0]).toMatchObject({ outcomeId: "registered" });
    await expect(
      forms.listSubmissionsForReview({ ...filters, answers: [], cursor }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(
      (
        await forms.listSubmissionsForReview({
          ...filters,
          answers: [{ fieldId: "topics", op: "equals", value: "east" }],
        })
      ).items,
    ).toEqual([]);
    expect((await service.forTenant("other").listSubmissionsForReview(filters)).items).toEqual([]);
  });
});

it("exports filtered responses across revisions from one snapshot with opt-in private data", async () => {
  await withSchema("text", async (pool, db) => {
    const service = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    });
    const forms = service.forTenant("org");
    const definition: Definition = {
      formatVersion: 2,
      context: [{ id: "campaign", label: "Campaign", type: "text", defaultValue: "internal" }],
      steps: [{ id: "entry", fields: [{ id: "name", label: "Name", type: "text" }] }],
      privateScores: [{ id: "score", formula: { op: "value", value: 5 } }],
    };
    const form = await forms.createForm({ key: "export", definition });
    const first = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const older = await collector.submit(
      {
        form: first.ref,
        intent: "finalize",
        idempotencyKey: "older",
        answers: { name: "Acme North" },
      },
      { context: { campaign: "partner" } },
    );

    const anotherOlder = await collector.submit({
      form: first.ref,
      intent: "finalize",
      idempotencyKey: "first",
      answers: { name: "Acme West" },
    });
    const edited = await forms.updateDefinition({
      form,
      definition: {
        ...definition,
        steps: [{ id: "entry", fields: [{ id: "name", label: "Company", type: "text" }] }],
      },
    });
    const second = await forms.publish({ form: edited });
    const recent = await collector.submit(
      {
        form: second.ref,
        intent: "finalize",
        idempotencyKey: "recent",
        answers: { name: 'Acme "South", Inc.' },
      },
      { context: { campaign: "direct" } },
    );
    await pool.query(
      `UPDATE ${schema}.submission SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1`,
      [older.submission.id],
    );
    await pool.query(
      `UPDATE ${schema}.submission SET created_at = '2025-01-01T00:00:00Z' WHERE id = $1`,
      [anotherOlder.submission.id],
    );

    const input = {
      formId: form.id,
      answers: [{ fieldId: "name", op: "contains", value: "acme" }],
    } as const;
    const seen: unknown[] = [];
    const manifest: SubmissionExportRevision[] = [];
    const result = await forms.exportSubmissionsForReview(input, {
      format: "ndjson",
      batchSize: 1,
      async writeRevision(revision) {
        await Promise.resolve();
        manifest.push(revision);
      },
      async write(chunk) {
        const row = JSON.parse(chunk);
        expect(manifest.map((revision) => revision.form)).toContainEqual(row.form);
        seen.push(row);
        if (seen.length === 1) {
          expect(await forms.eraseSubmission(older.submission.id)).toEqual({ erased: true });
          expect(await forms.eraseSubmission(anotherOlder.submission.id)).toEqual({ erased: true });
        }
      },
    });
    expect(result).toEqual({ count: 3 });
    expect(manifest).toMatchObject([
      { form: second.ref, definition: { steps: [{ fields: [{ label: "Company" }] }] } },
      { form: first.ref, definition: { steps: [{ fields: [{ label: "Name" }] }] } },
    ]);
    for (const { definition } of manifest) {
      expect(definition).not.toHaveProperty("privateScores");
      expect(definition).not.toHaveProperty("context.0.defaultValue");
    }
    expect(seen).toMatchObject([
      { id: recent.submission.id, form: second.ref, answers: { name: 'Acme "South", Inc.' } },
      { id: older.submission.id, form: first.ref, answers: { name: "Acme North" } },
      { id: anotherOlder.submission.id, form: first.ref, answers: { name: "Acme West" } },
    ]);
    for (const row of seen) {
      expect(row).not.toHaveProperty("context");
      expect(row).not.toHaveProperty("privateScores");
    }

    const authorized: unknown[] = [];
    await forms.exportSubmissionsForReview(
      {
        ...input,
        revisionId: second.ref.revisionId,
        includeContext: true,
        includePrivateScores: true,
      },
      {
        format: "ndjson",
        write: (chunk) => {
          authorized.push(JSON.parse(chunk));
        },
      },
    );
    expect(authorized).toMatchObject([
      {
        id: recent.submission.id,
        context: { campaign: "direct" },
        privateScores: { score: 5 },
      },
    ]);
    expect(
      await service.forTenant("other").exportSubmissionsForReview(input, {
        format: "ndjson",
        writeRevision() {
          throw new Error("No tenant definition should be emitted.");
        },
        write() {
          throw new Error("No tenant data should be emitted.");
        },
      }),
    ).toEqual({ count: 0 });

    const chunks: string[] = [];
    const csv = await forms.exportSubmissionsForReview(input, {
      format: "csv",
      write: (chunk) => {
        chunks.push(chunk);
      },
    });
    expect(csv).toEqual({ count: 1 });
    expect(chunks[0]).toContain("submission_id,form_id,revision_id");
    expect(chunks[1]).toContain('""name"":""Acme \\""South\\"", Inc.""');
  });
});

it("rejects misspelled export filters and stops emitting when cancelled", async () => {
  await withSchema("text", async (_pool, db) => {
    const { forms, published } = await publish(db);
    const collector = forms.forCollector("respondent");
    await collector.submit(submit(published.ref, "one"));
    await collector.submit(submit(published.ref, "two"));

    const badInput = { formId: published.ref.id, statuz: "finalized" };
    await expect(
      forms.exportSubmissionsForReview(badInput, { format: "ndjson", write() {} }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    const controller = new AbortController();
    let writes = 0;
    await expect(
      forms.exportSubmissionsForReview(
        { formId: published.ref.id },
        {
          format: "ndjson",
          batchSize: 1,
          signal: controller.signal,
          write() {
            writes += 1;
            controller.abort();
          },
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(writes).toBe(1);

    const manifestController = new AbortController();
    const write = vi.fn();
    await expect(
      forms.exportSubmissionsForReview(
        { formId: published.ref.id },
        {
          format: "ndjson",
          signal: manifestController.signal,
          writeRevision() {
            manifestController.abort();
          },
          write,
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(write).not.toHaveBeenCalled();

    expect((await forms.listSubmissionsForReview({ formId: published.ref.id })).items).toHaveLength(
      2,
    );
  });
});

it("caps export pages by projected bytes, preserving order and oversized rows", async () => {
  await withSchema("text", async (pool, db) => {
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const pages: string[][] = [];
    const trackedStore: FormsStore<Tx> = {
      ...store,
      readSnapshot(work) {
        return store.readSnapshot((session) =>
          work({
            ...session,
            async listSubmissionsForExport(tenantId, query, projection) {
              const page = await session.listSubmissionsForExport(tenantId, query, projection);
              pages.push(page.map((row) => row.id));
              return page;
            },
          }),
        );
      },
    };
    const forms = createForms({ store: trackedStore, receiptSecret: secret }).forTenant("org");
    const form = await forms.createForm({ key: "bounded-export", definition });
    const published = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const names = ["First", "Second", "界".repeat(800), "Fourth"];
    const ids: string[] = [];
    for (const [index, name] of names.entries()) {
      const receipt = await collector.submit({
        ...submit(published.ref, `bounded-${index}`),
        answers: { name },
      });
      const { id } = receipt.submission;
      ids.push(id);
      await pool.query(`UPDATE ${schema}.submission SET created_at = $2 WHERE id = $1`, [
        id,
        `2026-01-0${4 - index}T00:00:00Z`,
      ]);
    }

    const seen: string[] = [];
    const result = await forms.exportSubmissionsForReview(
      { formId: form.id },
      {
        format: "ndjson",
        maxBatchBytes: 1_600,
        write(chunk) {
          const row = JSON.parse(chunk) as { answers: { name: string } };
          seen.push(row.answers.name);
        },
      },
    );
    expect(result).toEqual({ count: 4 });
    expect(seen).toEqual(names);
    expect(pages).toEqual([ids.slice(0, 2), ids.slice(2, 3), ids.slice(3, 4), []]);

    pages.length = 0;
    await forms.exportSubmissionsForReview(
      { formId: form.id, answerPaths: [] },
      { format: "ndjson", maxBatchBytes: 1_600, write() {} },
    );
    expect(pages).toEqual([ids.slice(0, 3), ids.slice(3, 4), []]);
  });
});

it("exports only allowed answer paths and keeps unrelated branches out of the SQL response", async () => {
  await withSchema("text", async (_pool, db) => {
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const forms = createForms({ store, receiptSecret: secret }).forTenant("org");
    const definition = defineForm({
      formatVersion: 2,
      steps: [
        {
          id: "order",
          fields: [
            { id: "email", label: "Email", type: "email" },
            { id: "amount", label: "Amount", type: "decimal", precision: 12, scale: 2 },
            {
              id: "orders",
              label: "Orders",
              type: "repeat",
              maxItems: 3,
              fields: [
                { id: "note", label: "Internal note", type: "text" },
                {
                  id: "deliveries",
                  label: "Deliveries",
                  type: "repeat",
                  maxItems: 3,
                  fields: [
                    { id: "city", label: "City", type: "text" },
                    { id: "street", label: "Street", type: "text" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const form = await forms.createForm({ key: "export-answers", definition });
    const published = await forms.publish({ form });
    const orders = [
      {
        id: "primary",
        values: {
          note: "private-note",
          deliveries: [
            { id: "one", values: { city: "Taipei", street: "private-street" } },
            { id: "unselected", values: { street: "another-private-street" } },
          ],
        },
      },
      { id: "unselected", values: { note: "another-private-note" } },
    ];
    await forms.forCollector("respondent").submit({
      form: published.ref,
      intent: "finalize",
      idempotencyKey: "order",
      answers: { email: "private@example.com", amount: "12.50", orders },
    });

    const filters = { formId: form.id };
    const [row] = await store.readSnapshot((session) =>
      session.listSubmissionsForExport(
        "org",
        { filters, after: null, limit: 1 },
        {
          includeContext: false,
          includePrivateScores: false,
          answerRootFields: ["orders", "amount"],
        },
      ),
    );
    expect(row?.answers).toEqual({ amount: "12.50", orders });

    const allowed = ["amount", ["orders", "deliveries", "city"]] as const;
    const selected = {
      amount: "12.50",
      orders: [
        { id: "primary", values: { deliveries: [{ id: "one", values: { city: "Taipei" } }] } },
      ],
    };
    for (const format of ["csv", "ndjson"] as const) {
      const write = vi.fn<(chunk: string) => void>();
      const found = await forms.exportSubmissionsForReview(
        {
          ...filters,
          answers: [{ fieldId: "email", op: "equals", value: "private@example.com" }],
          answerPaths: allowed,
        },
        { format, write },
      );
      expect(found).toEqual({ count: 1 });
      const body = write.mock.calls.map(([chunk]) => chunk).join("");
      expect(body).not.toContain("private@example.com");
      expect(body).not.toContain("private-note");
      expect(body).not.toContain("private-street");
      expect(body).not.toContain("unselected");
      if (format === "ndjson") expect(JSON.parse(body).answers).toEqual(selected);
      else expect(body).toContain(JSON.stringify(selected).replaceAll('"', '""'));
    }

    for (const answerPaths of [[], ["orders"]] as const) {
      const write = vi.fn<(chunk: string) => void>();
      await forms.exportSubmissionsForReview(
        { ...filters, answerPaths },
        { format: "ndjson", write },
      );
      expect(JSON.parse(write.mock.calls[0]?.[0] ?? "").answers).toEqual({});
    }
    const write = vi.fn();
    await expect(
      forms.exportSubmissionsForReview(
        { ...filters, answerPaths: ["orders", ["orders", "deliveries", "city"]] },
        { format: "csv", write },
      ),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(write).not.toHaveBeenCalled();
  });
});

it("enforces export opt-ins even when a custom store returns additional private fields", async () => {
  await withSchema("text", async (pool) => {
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    const customStore: typeof store = {
      ...store,
      readSnapshot(work) {
        return store.readSnapshot((session) =>
          work({
            ...session,
            async listSubmissionsForExport(tenantId, query) {
              const rows = await session.listSubmissionsForExport(tenantId, query, {
                includeContext: true,
                includePrivateScores: true,
              });
              return rows.map((row) => ({
                ...row,
                answers: { ...row.answers, privateAnswer: "PRIVATE-ANSWER" },
                context: { source: "PRIVATE-CONTEXT" },
                privateScores: { score: 131313 },
                adapterMetadata: "PRIVATE-METADATA",
              }));
            },
          }),
        );
      },
    };
    const forms = createForms({ store: customStore, receiptSecret: secret }).forTenant("org");
    const form = await forms.createForm({ key: "projection", definition });
    const published = await forms.publish({ form });
    await forms.forCollector("respondent").submit(submit(published.ref, "response"));

    for (const format of ["csv", "ndjson"] as const) {
      for (const [includeContext, includePrivateScores] of [
        [false, false],
        [true, false],
        [false, true],
      ] as const) {
        let output = "";
        await forms.exportSubmissionsForReview(
          {
            formId: form.id,
            answerPaths: ["name"],
            includeContext,
            includePrivateScores,
          },
          {
            format,
            write(chunk) {
              output += chunk;
            },
          },
        );
        expect(output.includes("PRIVATE-CONTEXT")).toBe(includeContext);
        expect(output.includes("131313")).toBe(includePrivateScores);
        expect(output).not.toContain("PRIVATE-METADATA");
        expect(output).not.toContain("PRIVATE-ANSWER");
      }
    }
  });
});

it("pins URL-bound hidden values and only exposes declared client values to the collector", async () => {
  await withSchema("text", async (_pool, db) => {
    const forms = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    }).forTenant("org");
    const form = await forms.createForm({
      key: "campaign",
      definition: {
        formatVersion: 2,
        outcomes: [{ id: "partner", label: "Partner" }],
        context: [
          {
            id: "campaign",
            label: "Campaign",
            type: "text",
            queryParameter: "utm_campaign",
            exposure: "client",
            defaultValue: "direct",
          },
          { id: "group", label: "Internal group", type: "text", defaultValue: "private-group" },
        ],
        steps: [
          {
            id: "start",
            fields: [{ id: "name", label: "Name", type: "text" }],
            branches: [
              {
                when: {
                  op: "all",
                  conditions: [
                    { source: "context", field: "campaign", equals: "partner" },
                    { source: "context", field: "group", op: "present" },
                  ],
                },
                to: { outcome: "partner" },
              },
            ],
          },
        ],
      },
    });
    const published = await forms.publish({ form });
    expect(JSON.stringify(published)).not.toContain("private-group");
    const capture = readHiddenFields(
      published.definition,
      new URLSearchParams("utm_campaign=partner&group=spoofed"),
    );
    if (!capture.ok) throw new Error("Expected the query params to validate.");

    const collector = forms.forCollector("respondent");
    const request = {
      form: published.ref,
      intent: "save",
      idempotencyKey: "start",
      answers: {},
    } as const;
    const draft = await collector.submit(request, { context: capture.value });
    expect(await collector.getHiddenFields(draft.submission.id)).toEqual({ campaign: "partner" });
    expect(await forms.forCollector("other").getHiddenFields(draft.submission.id)).toBeNull();
    expect(await collector.getSubmission(draft.submission.id)).not.toHaveProperty("context");
    const resumed = await collector.getSubmissionView(draft.submission.id);
    expect(resumed).toMatchObject({
      submission: { ref: draft.submission, form: published.ref },
      publication: { ref: published.ref },
      progress: { submission: draft.submission },
      hiddenFields: { campaign: "partner" },
    });
    expect(resumed?.submission).not.toHaveProperty("context");
    expect(resumed?.progress).not.toHaveProperty("branchTrace");
    expect(await forms.forCollector("other").getSubmissionView(draft.submission.id)).toBeNull();

    const finalized = await collector.submit({
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    });
    expect(await collector.getHiddenFields(finalized.submission.id)).toEqual({
      campaign: "partner",
    });
    expect(await forms.getSubmissionForReview(finalized.submission.id)).toMatchObject({
      context: { campaign: "partner", group: "private-group" },
    });

    const exported: unknown[] = [];
    expect(
      await forms.exportSubmissionsForReview(
        {
          formId: form.id,
          outcomeId: "partner",
          includeContext: true,
        },
        {
          format: "ndjson",
          write: (chunk) => {
            exported.push(JSON.parse(chunk));
          },
        },
      ),
    ).toEqual({ count: 1 });
    expect(exported).toMatchObject([
      {
        id: finalized.submission.id,
        outcomeId: "partner",
        context: { campaign: "partner", group: "private-group" },
      },
    ]);
  });
});

it("captures one immutable checkpoint with the draft and receipt, and erases it with the submission", async () => {
  await withSchema("text", async (_pool, db) => {
    const app = leadQualifier(db, secret, "sales");
    const form = await app.forms.createForm({
      key: "checkpoint-lifecycle",
      definition: leadDefinition,
    });
    const original = await app.forms.publish({ form });
    const collector = app.forms.forCollector("visitor");
    const request = {
      form: original.ref,
      intent: "save",
      checkpointStepId: "contact",
      answers: { email: "alex@example.com", market: "eu", region: "north" },
      idempotencyKey: "capture-contact",
    } as const;

    await expect(collector.submit({ ...request, answers: {} })).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "required", path: ["email"] }],
    });
    await expect(
      db.transaction(async (tx) => {
        await app.forms.inTransaction(tx).forCollector("visitor").submit(request);
        throw new Error("outbox rollback");
      }),
    ).rejects.toThrow("outbox rollback");
    expect((await app.forms.listSubmissionsForReview({ formId: form.id })).items).toEqual([]);

    const [captured, retry] = await Promise.all([
      collector.submit(request),
      collector.submit(request),
    ]);
    const { submission } = captured;
    expect(captured.checkpointStepId).toBe("contact");
    expect(retry.submission).toEqual(submission);
    expect(captured.replayed).not.toBe(retry.replayed);

    await expect(
      collector.submit({
        submission,
        intent: "save",
        checkpointStepId: "contact",
        idempotencyKey: "duplicate-contact",
        changes: { set: { email: "unused@example.com" } },
      }),
    ).rejects.toMatchObject({ code: "CHECKPOINT_ALREADY_CAPTURED" });
    const updated = await collector.submit({
      submission,
      intent: "save",
      idempotencyKey: "update-contact",
      changes: { set: { email: "new@example.com" } },
    });
    expect(updated.submission.version).toBe(submission.version + 1);

    const snapshot = await app.forms.getCheckpointForReview(submission.id, "contact");
    expect(snapshot).toEqual({
      submission,
      form: original.ref,
      stepId: "contact",
      stepIds: ["welcome", "contact"],
      answers: { email: "alex@example.com" },
      capturedAt: expect.any(String),
    });
    const otherTenant = leadQualifier(db, secret, "other");
    expect(await otherTenant.forms.getCheckpointForReview(submission.id, "contact")).toBeNull();
    expect(
      (
        await app.forms.listSubmissionsForReview({
          formId: form.id,
          checkpointStepId: "contact",
        })
      ).items,
    ).toMatchObject([{ id: submission.id }]);

    const exported: unknown[] = [];
    await app.forms.exportSubmissionsForReview(
      { formId: form.id, checkpointStepId: "contact" },
      {
        format: "ndjson",
        write: (chunk) => {
          exported.push(JSON.parse(chunk));
        },
      },
    );
    expect(exported).toMatchObject([{ id: submission.id, answers: { email: "new@example.com" } }]);

    expect(await app.forms.eraseSubmission(submission.id)).toEqual({ erased: true });
    expect(await app.forms.getCheckpointForReview(submission.id, "contact")).toBeNull();
    await expect(collector.submit(request)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
  });
});

it("reference workflow preserves a lead checkpoint, pinned resume, and outcome across publishing", async () => {
  await withSchema("text", async (_pool, db) => {
    await installLeadResumeTokens(db);
    const app = leadQualifier(db, secret, "sales");
    const form = await app.forms.createForm({ key: "lead-qualifier", definition: leadDefinition });
    const original = await app.forms.publish({ form });
    const url = new URLSearchParams("utm_campaign=partner");

    const started = await app.captureAtCheckpoint(
      original,
      "visitor",
      "alex@example.com",
      url,
      "checkpoint",
    );
    if (!started.ok) throw new Error("Expected a valid lead checkpoint.");
    const { receipt, token } = started.value;
    expect(receipt).toMatchObject({ status: "draft", checkpointStepId: "contact" });
    expect(await app.resume("other", token)).toBeNull();
    const retry = await app.captureAtCheckpoint(
      original,
      "visitor",
      "alex@example.com",
      url,
      "checkpoint",
    );
    expect(retry).toEqual({ ok: true, value: { token, receipt: { ...receipt, replayed: true } } });
    expect(
      (await app.forms.listSubmissionsForReview({ formId: form.id, status: "draft" })).items,
    ).toMatchObject([{ id: receipt.submission.id }]);

    const editable = await app.forms.updateDefinition({
      form,
      definition: {
        ...leadDefinition,
        steps: [
          leadDefinition.steps[0],
          leadDefinition.steps[1],
          { ...leadDefinition.steps[2], branches: [] },
        ],
      },
    });
    const latest = await app.forms.publish({ form: editable });
    const resumed = await app.resume("visitor", token);
    if (!resumed?.publication) throw new Error("Expected the pinned lead to resume.");
    expect(resumed.publication).toMatchObject({ ref: original.ref, acceptance: "closing" });
    expect(resumed.progress.submission).toEqual(resumed.submission.ref);
    expect(resumed.hiddenFields).toEqual({});
    expect(resumed.submission).not.toHaveProperty("context");
    expect(resumed.publication.definition).toMatchObject({
      steps: [
        { id: "welcome", fields: [], layout: leadDefinition.steps[0].layout },
        { id: "contact" },
        { id: "qualification" },
      ],
    });
    expect(resumed.progress.steps).toMatchObject([
      { id: "welcome", fieldIds: [], complete: true },
      { id: "contact", complete: true },
      { id: "qualification", complete: false },
    ]);

    const changes = { set: { market: "eu", region: "north" } };
    const sample = { ...resumed.submission.answers, ...changes.set };
    expect(app.previewDefinition(latest, sample, { campaign: "partner" })).toMatchObject({
      ok: true,
      value: { outcomeId: "followup" },
    });

    const collector = app.forms.forCollector("visitor");
    const saved = await collector.submit({
      submission: resumed.submission.ref,
      intent: "save",
      idempotencyKey: "qualification",
      changes,
    });
    const preview = await collector.getProgress(saved.submission.id);
    expect(preview).toMatchObject({ complete: true, outcomeId: "demo" });
    expect(preview?.steps.at(-1)).toMatchObject({
      fieldIds: ["market", "region"],
      availableOptionIds: { region: ["central", "north"] },
    });

    const switched = await collector.submit({
      submission: saved.submission,
      intent: "save",
      idempotencyKey: "switch-market",
      changes: { set: { market: "us" } },
    });
    const switchedProgress = await collector.getProgress(switched.submission.id);
    expect(switchedProgress?.steps.at(-1)?.availableOptionIds).toEqual({
      region: ["east", "west"],
    });
    expect(switchedProgress?.issues).toContainEqual({ code: "invalid_choice", path: ["region"] });
    await expect(
      collector.submit({
        submission: switched.submission,
        intent: "finalize",
        idempotencyKey: "stale-region",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "invalid_choice", path: ["region"] }],
    });

    const request = {
      submission: switched.submission,
      changes: { set: { market: "eu" } },
      intent: "finalize",
      idempotencyKey: "complete",
    } as const;
    const finalized = await collector.submit(request);
    expect(finalized).toMatchObject({ status: "finalized", outcomeId: "demo" });
    expect(await collector.submit(request)).toEqual({ ...finalized, replayed: true });
    expect(
      await app.forms.getCheckpointForReview(finalized.submission.id, "contact"),
    ).toMatchObject({
      submission: receipt.submission,
      form: original.ref,
      answers: { email: "alex@example.com" },
    });

    const rows: unknown[] = [];
    expect(
      await app.forms.exportSubmissionsForReview(
        { formId: form.id, status: "finalized", outcomeId: "demo" },
        {
          format: "ndjson",
          write(chunk) {
            rows.push(JSON.parse(chunk));
          },
        },
      ),
    ).toEqual({ count: 1 });
    expect(rows).toMatchObject([
      {
        form: original.ref,
        outcomeId: "demo",
        answers: {
          email: "alex@example.com",
          market: "eu",
          region: "north",
        },
      },
    ]);
  });
});

it("reference workflow resumes vendor onboarding and records one competing review decision", async () => {
  await withSchema("text", async (pool, db) => {
    await installVendorWorkflow(db);
    const app = vendorOnboarding(db, secret, "buyer");
    const collector = app.forms.forCollector("vendor");
    const form = await app.forms.createForm({
      key: "vendor-onboarding",
      definition: vendorDefinition,
      policy: app.policy,
    });
    const original = await app.forms.publish({ form });
    const company = { name: "Example Trading", international: true };
    const draft = await collector.submit({
      form: original.ref,
      answers: company,
      intent: "save",
      idempotencyKey: "open-intake",
    });

    const revised = await app.forms.updateDefinition({
      form,
      definition: {
        ...vendorDefinition,
        steps: [
          vendorDefinition.steps[0],
          vendorDefinition.steps[1],
          {
            id: "tax",
            fields: [{ id: "taxId", type: "text", label: "Tax ID", required: true }],
          },
        ],
      },
    });
    const latest = await app.forms.publish({ form: revised });
    const resumed = await collector.getSubmissionView(draft.submission.id);
    expect(resumed?.publication).toMatchObject({ ref: original.ref, acceptance: "closing" });
    expect(resumed?.progress.steps.map((step) => step.id)).toEqual(["company", "due_diligence"]);

    const contacts = [
      { id: "primary", values: { email: "main@example.test" } },
      { id: "secondary", values: { email: "finance@example.test" } },
    ];
    const dueDiligence = { contacts, certificate: ["file_verified_certificate"] };
    const finalize = {
      submission: draft.submission,
      intent: "finalize",
      changes: { set: dueDiligence },
      idempotencyKey: "finalize-intake",
    } as const;
    await pool.query(`
      INSERT INTO ${schema}.reference_vendor_upload VALUES
        ('buyer', 'file_verified_certificate', 'other-vendor', true),
        ('other-buyer', 'file_verified_certificate', 'vendor', true)
    `);
    await expect(collector.submit(finalize)).rejects.toMatchObject({
      code: "ACCEPTANCE_REFUSED",
      reason: "UPLOAD_UNAVAILABLE",
    });
    expect((await collector.getSubmission(draft.submission.id))?.ref).toEqual(draft.submission);
    expect(
      (await pool.query(`SELECT submission_id FROM ${schema}.reference_vendor_review`)).rows,
    ).toEqual([]);

    await pool.query(`
      UPDATE ${schema}.reference_vendor_upload SET collector_id = 'vendor'
      WHERE tenant_id = 'buyer' AND id = 'file_verified_certificate'
    `);
    const first = await collector.submit(finalize);
    expect(await collector.submit(finalize)).toEqual({ ...first, replayed: true });
    expect(
      (await pool.query(`SELECT assignee, decision FROM ${schema}.reference_vendor_review`)).rows,
    ).toEqual([{ assignee: "compliance", decision: null }]);

    const amendmentRequest = {
      form: latest.ref,
      amendsSubmissionId: first.submission.id,
      answers: { ...company, ...dueDiligence, taxId: "TAX-123" },
      intent: "finalize",
      idempotencyKey: "correct-intake",
    } as const;
    await expect(collector.submit(amendmentRequest)).rejects.toMatchObject({
      code: "ACCEPTANCE_REFUSED",
      reason: "CORRECTION_NOT_REQUESTED",
    });
    expect(await app.decide(first.submission.id, "procurement", "approved")).toBe(false);
    const other = vendorOnboarding(db, secret, "other-buyer");
    expect(await other.decide(first.submission.id, "compliance", "approved")).toBe(false);
    expect(await app.decide(first.submission.id, "compliance", "correction_requested")).toBe(true);
    const amendment = await collector.submit(amendmentRequest);
    const nextId = amendment.submission.id;

    const lock = await pool.connect();
    await lock.query("BEGIN");
    await lock.query(
      `SELECT 1 FROM ${schema}.reference_vendor_review WHERE submission_id = $1 FOR UPDATE`,
      [nextId],
    );
    const approve = app.decide(nextId, "compliance", "approved");
    const reject = app.decide(nextId, "compliance", "rejected");
    try {
      await expect
        .poll(
          async () => {
            const active = await pool.query(`
          SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock'
            AND position('UPDATE "${schema}".reference_vendor_review' in query) > 0
        `);
            return active.rowCount;
          },
          { timeout: 2_000 },
        )
        .toBe(2);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
      await Promise.all([approve, reject]);
    }
    expect([await approve, await reject].filter(Boolean)).toHaveLength(1);
    const expectedDecision = (await approve) ? "approved" : "rejected";
    const deliveries = await pool.query(
      `SELECT submission_id, decision FROM ${schema}.reference_vendor_delivery`,
    );
    expect(deliveries.rows).toHaveLength(2);
    expect(deliveries.rows).toEqual(
      expect.arrayContaining([
        { submission_id: first.submission.id, decision: "correction_requested" },
        { submission_id: nextId, decision: expectedDecision },
      ]),
    );
    expect(await app.decide(nextId, "compliance", expectedDecision)).toBe(false);

    expect(await app.forms.getSubmissionLineageForReview(nextId)).toMatchObject({
      previousSubmissionId: first.submission.id,
    });
    expect(await app.forms.getSubmissionForReview(first.submission.id)).toMatchObject({
      form: original.ref,
      answers: { ...company, ...dueDiligence },
    });
    expect(await app.forms.getSubmissionForReview(nextId)).toMatchObject({
      form: latest.ref,
      answers: amendmentRequest.answers,
    });
  });
});

it("resumes a pinned amendment draft and commits only one finalized successor", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, form, published } = await publish(db);
    const collector = forms.forCollector("respondent");
    const original = await collector.submit(submit(published.ref, "original"));
    const begin = {
      ...submit(published.ref, "start-correction"),
      intent: "save",
      answers: { name: "Corrected" },
      amendsSubmissionId: original.submission.id,
    } as const;
    await expect(forms.forCollector("other").submit(begin)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const first = await collector.submit(begin);
    const second = await collector.submit({ ...begin, idempotencyKey: "competing-draft" });
    expect(await collector.submit(begin)).toEqual({ ...first, replayed: true });
    expect(await collector.getSubmissionView(first.submission.id)).toMatchObject({
      submission: { amendsSubmissionId: original.submission.id, status: "draft" },
    });
    expect(await forms.getSubmissionLineageForReview(original.submission.id)).toMatchObject({
      nextSubmissionId: null,
    });

    // An adapter that doesn't know about the marker cannot finalize the draft as a standalone response.
    await expect(
      pool.query(`UPDATE ${schema}.submission SET status = 'finalized' WHERE id = $1`, [
        first.submission.id,
      ]),
    ).rejects.toMatchObject({ code: "23514" });

    const edit = await forms.updateDefinition({ form, definition });
    const latest = await forms.publish({ form: edit });
    expect(latest.ref).not.toEqual(published.ref);

    const attempts = [first, second].map((receipt, index) => ({
      submission: receipt.submission,
      intent: "finalize" as const,
      idempotencyKey: `finish-${index}`,
    }));
    const results = await Promise.allSettled(attempts.map((command) => collector.submit(command)));
    const winners = results.filter((result) => result.status === "fulfilled");
    const losers = results.filter((result) => result.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.reason).toMatchObject({ code: "SUBMISSION_ALREADY_AMENDED" });
    const winner = winners[0]?.value;
    if (!winner) throw new Error("Expected a finalized amendment.");
    const finalized = await collector.getSubmission(winner.submission.id);
    expect(finalized).toMatchObject({
      form: published.ref,
      status: "finalized",
      answers: { name: "Corrected" },
    });
    expect(finalized).not.toHaveProperty("amendsSubmissionId");
    expect(await forms.getSubmissionLineageForReview(winner.submission.id)).toMatchObject({
      previousSubmissionId: original.submission.id,
    });
    expect(await collector.getSubmission(original.submission.id)).toMatchObject({
      answers: { name: "Alex" },
    });
  });
});

it("refuses to finalize a linked draft after its predecessor is erased", async () => {
  await withSchema("text", async (_pool, db) => {
    const { forms, published } = await publish(db);
    const collector = forms.forCollector("respondent");
    const original = await collector.submit(submit(published.ref, "original"));
    const pending = await collector.submit({
      ...submit(published.ref, "start-correction"),
      intent: "save",
      amendsSubmissionId: original.submission.id,
    });
    await forms.eraseSubmission(original.submission.id);
    await expect(
      collector.submit({
        submission: pending.submission,
        intent: "finalize",
        idempotencyKey: "finish",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await collector.getSubmission(pending.submission.id)).toMatchObject({
      ref: pending.submission,
      status: "draft",
      amendsSubmissionId: original.submission.id,
    });
  });
});

it("reference workflow calculates a term sheet exactly and links an amendment to an immutable original", async () => {
  await withSchema("text", async (_pool, db) => {
    await installTermSheetLedger(db);
    type TermSheetRequest = SubmitRequestFor<typeof termSheetDefinition>;
    expectTypeOf<TermSheetRequest>().toMatchTypeOf<SubmitRequest>();
    expectTypeOf<
      StartSubmissionOptionsFor<typeof termSheetDefinition>
    >().toMatchTypeOf<StartSubmissionOptions>();
    type TermSheetChanges = NonNullable<
      Extract<TermSheetRequest, { submission: unknown }>["changes"]
    >;
    type ItemEdits = NonNullable<TermSheetChanges["items"]>[number];
    type LegUpdate = Extract<ItemEdits, { op: "update" }>;
    type AllocationEdit = NonNullable<LegUpdate["items"]>[number];
    expectTypeOf<Extract<AllocationEdit, { op: "update" }>["set"]>().toEqualTypeOf<
      { readonly book?: string; readonly notional?: string } | undefined
    >();
    expectTypeOf<AllocationEdit["group"]>().toEqualTypeOf<"allocations">();
    expectTypeOf<Extract<ItemEdits, { op: "append" }>["group"]>().toEqualTypeOf<"legs">();
    const app = termSheet(db, secret, "desk");
    const form = await app.forms.createForm({
      key: "term-sheet",
      definition: termSheetDefinition,
      policy: app.policy,
    });
    const first = await app.forms.publish({ form });

    function leg(id: string, notional: string) {
      return { id, values: { allocations: [{ id: "primary", values: { book: "A", notional } }] } };
    }

    const initial = {
      annualRate: "0.06",
      legs: [leg("one", "1.00")],
    };
    const duplicate = leg("one", "1.00");
    duplicate.values.allocations.push({ id: "secondary", values: { book: "A", notional: "2.00" } });
    const analyst = app.forms.forCollector("analyst");
    const invalidDraft = await analyst.submit(
      {
        form: first.ref,
        intent: "save",
        idempotencyKey: "duplicate-draft",
        answers: { ...initial, legs: [duplicate] },
      },
      { context: { owner: "analyst" } },
    );
    const issues = ["primary", "secondary"].map((id) => ({
      code: "check_failed",
      checkId: "one_allocation_per_book",
      path: ["legs", "one", "allocations", id, "book"],
    }));
    expect(await analyst.getSubmissionView(invalidDraft.submission.id)).toMatchObject({
      progress: { complete: false, issues },
    });
    const finalizeDraft = {
      submission: invalidDraft.submission,
      intent: "finalize",
      idempotencyKey: "duplicate-finalize",
    } as const;
    await expect(analyst.submit(finalizeDraft)).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues,
    });
    expect((await analyst.getSubmission(invalidDraft.submission.id))?.ref).toEqual(
      invalidDraft.submission,
    );
    const corrected = await analyst.submit({
      ...finalizeDraft,
      changes: {
        items: [
          {
            op: "update",
            group: "legs",
            itemId: "one",
            items: [{ op: "remove", group: "allocations", itemId: "secondary" }],
          },
        ],
      },
    });
    expect(await app.review(corrected.submission.id)).toMatchObject({
      monthlyAmount: "0.00",
      submission: { answers: { totalNotional: "1.00" } },
    });

    expect(app.preview(first, "analyst", initial)).toEqual({
      ok: true,
      value: {
        answers: {
          ...initial,
          annualRate: "0.060000",
          totalNotional: "1.00",
          bookANotional: "1.00",
          bookACount: 1,
          bookARate: "0.060000",
          monthlyAmount: "0.00",
        },
        outcomeId: "standard",
      },
    });
    const base = await app.record(first, "analyst", initial, "original");
    const editable = await app.forms.updateDefinition({ form, definition: termSheetDefinition });
    const latest = await app.forms.publish({ form: editable });

    const amended = {
      ...initial,
      legs: [leg("one", "3.00")],
    };
    expect(app.preview(latest, "analyst", amended)).toMatchObject({
      ok: true,
      value: { answers: { monthlyAmount: "0.02" } },
    });
    await expect(
      app.record(latest, "other-owner", amended, "invalid", base.submission.id),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const amendment = await app.record(latest, "analyst", amended, "amendment", base.submission.id);
    expect(await app.record(latest, "analyst", amended, "amendment", base.submission.id)).toEqual({
      ...amendment,
      replayed: true,
    });
    await expect(
      app.record(latest, "analyst", amended, "fork", base.submission.id),
    ).rejects.toMatchObject({ code: "SUBMISSION_ALREADY_AMENDED" });

    expect(await app.review(base.submission.id)).toMatchObject({
      previousId: null,
      nextId: amendment.submission.id,
      monthlyAmount: "0.00",
      calculationVersion: "monthly-half-even-v1",
      recordedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      submission: { form: first.ref, answers: { totalNotional: "1.00", monthlyAmount: "0.00" } },
    });
    expect(await app.review(amendment.submission.id)).toMatchObject({
      previousId: base.submission.id,
      monthlyAmount: "0.02",
      calculationVersion: "monthly-half-even-v1",
      recordedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      submission: { form: latest.ref, answers: { totalNotional: "3.00", monthlyAmount: "0.02" } },
    });
    const crossTenant = termSheet(db, secret, "another-desk");
    expect(await crossTenant.review(amendment.submission.id)).toBeNull();

    const large = {
      ...initial,
      legs: [leg("one", "9007199254740993.00"), leg("two", "7.00")],
    };
    const largePreview = app.preview(latest, "analyst", large);
    expect(largePreview).toMatchObject({
      ok: true,
      value: {
        answers: { totalNotional: "9007199254741000.00", monthlyAmount: "45035996273705.00" },
        outcomeId: "enhanced",
      },
    });
    const largeReceipt = await app.record(latest, "analyst", large, "large");
    expect(largeReceipt.outcomeId).toBe("enhanced");
    expect(await app.review(largeReceipt.submission.id)).toMatchObject({
      monthlyAmount: "45035996273705.00",
      submission: {
        answers: { totalNotional: "9007199254741000.00", monthlyAmount: "45035996273705.00" },
      },
    });
    const multiBook = leg("multi-book", "1.25");
    multiBook.values.allocations.push({ id: "secondary", values: { book: "B", notional: "2.50" } });
    const multiBookTerms = { ...initial, legs: [multiBook] };
    expect(app.preview(latest, "analyst", multiBookTerms)).toMatchObject({
      ok: true,
      value: { answers: { totalNotional: "3.75", bookANotional: "1.25", bookACount: 1 } },
    });
    const multiBookReceipt = await app.record(latest, "analyst", multiBookTerms, "multiple-books");
    expect(await app.review(multiBookReceipt.submission.id)).toMatchObject({
      submission: {
        answers: { legs: [multiBook], totalNotional: "3.75", bookANotional: "1.25", bookACount: 1 },
      },
    });
    const otherBook = {
      ...initial,
      legs: [
        {
          id: "other",
          values: { allocations: [{ id: "other", values: { book: "B", notional: "2.50" } }] },
        },
      ],
    };
    const otherBookReceipt = await app.record(latest, "analyst", otherBook, "only-book-b");
    expect(await app.review(otherBookReceipt.submission.id)).toMatchObject({
      submission: { answers: { bookACount: 0, bookARate: "0.000000" } },
    });
  });
});

it("serializes competing amendments and removes the link when an endpoint is erased", async () => {
  await withSchema("text", async (_pool, db) => {
    let refuse = true;
    const { forms, published } = await publish(db, {
      id: "amendment",
      version: 1,
      async accept({ previousSubmission }) {
        if (!previousSubmission) return;
        expect(previousSubmission.answers).toEqual({ name: "Alex" });
        if (refuse) throw new AcceptanceRefused("AMENDMENT_REFUSED");
      },
    });
    const collector = forms.forCollector("respondent");
    const original = await collector.submit(submit(published.ref, "original"));
    const request = {
      ...submit(published.ref, "amendment"),
      amendsSubmissionId: original.submission.id,
      answers: { name: "Amended" },
    } as const;

    const draft = await collector.submit({ ...submit(published.ref, "draft"), intent: "save" });
    await expect(
      collector.submit({ ...request, amendsSubmissionId: draft.submission.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const separateForm = await forms.createForm({ key: "separate", definition });
    const separate = await forms.publish({ form: separateForm });
    await expect(collector.submit({ ...request, form: separate.ref })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    await expect(collector.submit(request)).rejects.toMatchObject({ code: "ACCEPTANCE_REFUSED" });
    expect(await forms.getSubmissionLineageForReview(original.submission.id)).toEqual({
      previousSubmissionId: null,
      nextSubmissionId: null,
    });
    const afterRefusal = await forms.listSubmissionsForReview({ formId: published.ref.id });
    expect(afterRefusal.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([draft.submission.id, original.submission.id]),
    );
    expect(afterRefusal.items).toHaveLength(2);

    refuse = false;
    const alternative = { ...request, idempotencyKey: "other-amendment" };
    const [first, second] = await Promise.allSettled([
      collector.submit(request),
      collector.submit(alternative),
    ]);
    const [winner, loser] = first.status === "fulfilled" ? [first, second] : [second, first];
    if (winner.status !== "fulfilled" || loser.status !== "rejected") {
      throw new Error("Expected exactly one amendment.");
    }
    expect(loser.reason).toMatchObject({ code: "SUBMISSION_ALREADY_AMENDED" });
    const next = winner.value.submission;
    expect(await forms.getSubmissionLineageForReview(original.submission.id)).toEqual({
      previousSubmissionId: null,
      nextSubmissionId: next.id,
    });
    expect(await forms.getSubmissionLineageForReview(next.id)).toEqual({
      previousSubmissionId: original.submission.id,
      nextSubmissionId: null,
    });

    const winningRequest = first.status === "fulfilled" ? request : alternative;
    const differentPredecessor = { ...winningRequest, amendsSubmissionId: next.id };
    await expect(collector.submit(differentPredecessor)).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });

    expect(await forms.eraseSubmission(original.submission.id)).toEqual({ erased: true });
    expect(await forms.getSubmissionLineageForReview(original.submission.id)).toBeNull();
    expect(await forms.getSubmissionLineageForReview(next.id)).toEqual({
      previousSubmissionId: null,
      nextSubmissionId: null,
    });
    expect(await collector.getSubmission(next.id)).toMatchObject({ answers: { name: "Amended" } });
    expect(await collector.submit(winningRequest)).toEqual({ ...winner.value, replayed: true });
  });
});

it("counts a revision's submission cohort, checkpoints, and outcomes without double-counting retries", async () => {
  await withSchema("text", async (_pool, db) => {
    const app = leadQualifier(db, secret, "sales");
    const form = await app.forms.createForm({ key: "lead-funnel", definition: leadDefinition });
    const published = await app.forms.publish({ form });
    const window = {
      createdFrom: "2026-01-01T00:00:00.000Z",
      createdBefore: "2026-02-01T00:00:00.000Z",
    };
    const input = { form: published.ref, ...window };
    expect(await app.forms.getSubmissionFunnelForReview(input)).toEqual({
      form: published.ref,
      started: 0,
      drafts: 0,
      finalized: 0,
      checkpoints: [],
      outcomes: [],
    });

    const collector = app.forms.forCollector("respondent");
    const answers = { email: "alex@example.com", market: "eu", region: "north" };
    const capture = {
      form: published.ref,
      intent: "save",
      checkpointStepId: "contact",
      answers,
      idempotencyKey: "capture",
    } as const;
    const draft = await collector.submit(capture, { context: { campaign: "partner" } });
    const finalized = await collector.submit({
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finalize",
    });
    expect(await collector.submit(capture, { context: { campaign: "partner" } })).toMatchObject({
      replayed: true,
    });
    const pending = await collector.submit({ ...capture, idempotencyKey: "pending" });
    const direct = await collector.submit({
      form: published.ref,
      intent: "finalize",
      answers,
      idempotencyKey: "direct",
    });
    const excluded = await collector.submit({ ...capture, idempotencyKey: "excluded" });

    const updated = await app.forms.updateDefinition({ form, definition: leadDefinition });
    const next = await app.forms.publish({ form: updated });
    const nextDraft = await collector.submit({
      ...capture,
      form: next.ref,
      idempotencyKey: "next",
    });

    await db.execute(sql`
      UPDATE ${schemaSql}.submission
      SET created_at = ${window.createdFrom}::timestamptz
      WHERE id IN (${finalized.submission.id}, ${pending.submission.id}, ${direct.submission.id}, ${nextDraft.submission.id})
    `);
    await db.execute(sql`
      UPDATE ${schemaSql}.submission
      SET created_at = ${window.createdBefore}::timestamptz
      WHERE id = ${excluded.submission.id}
    `);

    const expected = {
      form: published.ref,
      started: 3,
      drafts: 1,
      finalized: 2,
      checkpoints: [{ stepId: "contact", captured: 2, finalized: 1 }],
      outcomes: [
        { outcomeId: "demo", finalized: 1 },
        { outcomeId: "followup", finalized: 1 },
      ],
    };
    expect(await app.forms.getSubmissionFunnelForReview(input)).toEqual(expected);
    const otherTenant = leadQualifier(db, secret, "other");
    expect(await otherTenant.forms.getSubmissionFunnelForReview(input)).toBeNull();
    await expect(
      app.forms.getSubmissionFunnelForReview({
        ...input,
        createdBefore: window.createdFrom,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    expect(await app.forms.eraseSubmission(pending.submission.id)).toEqual({ erased: true });
    expect(await app.forms.getSubmissionFunnelForReview(input)).toEqual({
      ...expected,
      started: 2,
      drafts: 0,
      checkpoints: [{ stepId: "contact", captured: 1, finalized: 1 }],
    });
  });
});

it("pins cross-field checks and applies them to both respondent progress and finalization", async () => {
  await withSchema("text", async (_pool, db) => {
    const service = createForms({
      receiptSecret: secret,
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
    });
    const forms = service.forTenant("org");
    const fields: FlowField[] = [
      { id: "start", type: "date", label: "Arrival", required: true },
      { id: "end", type: "date", label: "Departure", required: true },
    ];
    const ref = await forms.createForm({
      key: "booking-dates",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "dates",
            fields,
            checks: [
              {
                id: "after_arrival",
                fieldId: "end",
                assert: {
                  op: "compare_fields",
                  left: { field: "end" },
                  right: { field: "start" },
                  comparison: "gt",
                },
              },
            ],
          },
        ],
      },
    });
    const publication = await forms.publish({ form: ref });
    const collector = forms.forCollector("guest");
    const draft = await collector.submit({
      form: publication.ref,
      intent: "save",
      answers: { start: "2026-04-10", end: "2026-04-09" },
      idempotencyKey: "draft",
    });
    const next = await forms.updateDefinition({
      form: ref,
      definition: { formatVersion: 2, steps: [{ id: "dates", fields }] },
    });
    await forms.publish({ form: next });

    const view = await collector.getSubmissionView(draft.submission.id);
    const issues = [{ code: "check_failed", path: ["end"], checkId: "after_arrival" }];
    expect(view?.publication.ref).toEqual(publication.ref);
    expect(view?.progress).toMatchObject({ complete: false, issues });

    const finish = {
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    } as const;
    await expect(collector.submit(finish)).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues,
    });
    const receipt = await collector.submit({ ...finish, changes: { set: { end: "2026-04-11" } } });
    expect(receipt.status).toBe("finalized");
  });
});

it("reference workflow finalizes a paid registration only after confirmation of the exact saved quote", async () => {
  await withSchema("text", async (_pool, db) => {
    await installRegistrationCheckout(db);
    const app = paidRegistration(db, secret, "event-organizer", "guest");
    const form = await app.forms.createForm({
      key: "paid-registration",
      definition: paidRegistrationDefinition,
      policy: { id: paidRegistrationPolicy.id, version: paidRegistrationPolicy.version },
    });
    const publication = await app.forms.publish({ form });
    const draft = await app.collector.submit({
      form: publication.ref,
      intent: "save",
      idempotencyKey: "new-registration",
      answers: { tickets: "2" },
    });
    expect(await app.beginCheckout(draft.submission, "first-checkout")).toEqual({
      checkoutId: "first-checkout",
      amountMinor: "3990",
      currency: "USD",
    });
    expect(await app.beginCheckout(draft.submission, "duplicate-start")).toMatchObject({
      checkoutId: "first-checkout",
    });
    await expect(
      app.collector.submit({
        submission: draft.submission,
        intent: "finalize",
        idempotencyKey: "unpaid",
      }),
    ).rejects.toMatchObject({
      code: "ACCEPTANCE_REFUSED",
      reason: "CHECKOUT_NOT_CONFIRMED_FOR_DRAFT",
    });
    expect(await app.recordVerifiedPayment("first-checkout", 3991n, "USD")).toBe(false);
    expect(await app.recordVerifiedPayment("first-checkout", 3990n, "EUR")).toBe(false);

    const revised = await app.collector.submit({
      submission: draft.submission,
      intent: "save",
      idempotencyKey: "change-quantity",
      changes: { set: { tickets: "3" } },
    });
    expect(await app.recordVerifiedPayment("first-checkout", 3990n, "USD")).toBe(true);
    await expect(app.finalizePayment("first-checkout")).rejects.toMatchObject({
      code: "STALE_REVISION",
    });
    expect(await app.beginCheckout(revised.submission, "revised-checkout")).toMatchObject({
      amountMinor: "5985",
    });
    expect(await app.recordVerifiedPayment("revised-checkout", 5985n, "USD")).toBe(true);
    await expect(
      app.collector.submit({
        submission: revised.submission,
        intent: "finalize",
        idempotencyKey: "changed-at-finalize",
        changes: { set: { tickets: "4" } },
      }),
    ).rejects.toMatchObject({
      code: "ACCEPTANCE_REFUSED",
      reason: "CHECKOUT_NOT_CONFIRMED_FOR_DRAFT",
    });

    const receipts = await Promise.all([
      app.finalizePayment("revised-checkout"),
      app.finalizePayment("revised-checkout"),
    ]);
    expect(receipts.filter(({ replayed }) => replayed)).toHaveLength(1);
    expect(receipts[0].submission).toEqual(receipts[1].submission);
    const published = await app.forms.getSubmissionForReview(revised.submission.id);
    expect(published).toMatchObject({
      status: "finalized",
      form: publication.ref,
      answers: { tickets: "3", quote: "59.85" },
    });
    const checkouts = await db.execute(sql`
      SELECT checkout_id, confirmed_at IS NOT NULL AS confirmed, consumed_at IS NOT NULL AS consumed
      FROM ${schemaSql}.reference_checkout ORDER BY checkout_id
    `);
    expect(checkouts.rows).toEqual([
      { checkout_id: "first-checkout", confirmed: true, consumed: false },
      { checkout_id: "revised-checkout", confirmed: true, consumed: true },
    ]);
  });
});

it("verifies pinned lookup selections at capture and finalization with tenant scope and rollback", async () => {
  await withSchema("text", async (_pool, db) => {
    await db.execute(sql`
      CREATE TABLE ${schemaSql}.test_catalog (
        tenant_id text NOT NULL,
        collector_id text NOT NULL,
        id text NOT NULL,
        version integer NOT NULL,
        PRIMARY KEY (tenant_id, id)
      )
    `);
    await db.execute(sql`
      INSERT INTO ${schemaSql}.test_catalog (tenant_id, collector_id, id, version)
      VALUES ('org', 'guest', 'local', 1), ('other-org', 'guest', 'foreign', 1),
             ('org', 'guest', '42', 1), ('org', 'guest', 'SKU:addon', 1)
    `);
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const unconfigured = createForms({ store, receiptSecret: secret }).forTenant("org");
    const verifyLookups = vi.fn<LookupVerifier<Tx>>(
      async ({ tenantId, collectorId, tx, lookups }) => {
        for (const { path, selectedId, source } of lookups) {
          const found = await tx.execute(sql`
          SELECT id FROM ${schemaSql}.test_catalog
          WHERE tenant_id = ${tenantId} AND collector_id = ${collectorId}
            AND id = ${selectedId} AND version = ${source.version}
          FOR SHARE
        `);
          if (found.rows.length === 0) {
            throw new FormsError("INVALID_ANSWERS", "A selection is unavailable.", [
              { code: "invalid_lookup", path },
            ]);
          }
        }
      },
    );
    const forms = createForms({ store, receiptSecret: secret, verifyLookups }).forTenant("org");

    function lookupDefinition(version: number) {
      const source = { id: "vendors", version };
      return defineForm({
        formatVersion: 2,
        steps: [
          {
            id: "contact",
            checkpoint: true,
            fields: [
              { id: "vendor", type: "lookup", label: "Vendor", required: true, source },
              { id: "addons", type: "multi_lookup", label: "Add-ons", maxSelections: 2, source },
            ],
          },
          {
            id: "detail",
            fields: [{ id: "backup", type: "lookup", label: "Backup", source }],
          },
        ],
      });
    }

    const editable = await forms.createForm({
      key: "catalog-intake",
      definition: lookupDefinition(1),
    });
    const publication = await forms.publish({ form: editable });
    const collector = forms.forCollector("guest");
    const draft = await unconfigured.forCollector("guest").submit({
      intent: "save",
      form: publication.ref,
      answers: { vendor: "local", backup: "foreign", addons: ["SKU:addon", "42"] },
      idempotencyKey: "draft",
    });
    expect(verifyLookups).not.toHaveBeenCalled();

    const latest = await forms.updateDefinition({
      form: editable,
      definition: lookupDefinition(2),
    });
    await forms.publish({ form: latest });
    const capture = {
      intent: "save",
      submission: draft.submission,
      checkpointStepId: "contact",
      idempotencyKey: "capture",
    } as const;
    await expect(unconfigured.forCollector("guest").submit(capture)).rejects.toMatchObject({
      code: "LOOKUP_VERIFIER_REQUIRED",
    });
    expect(await forms.getCheckpointForReview(draft.submission.id, "contact")).toBeNull();

    const captured = await collector.submit(capture);
    expect(await collector.submit(capture)).toEqual({ ...captured, replayed: true });
    expect(verifyLookups).toHaveBeenCalledTimes(1);
    expect(verifyLookups.mock.calls[0]?.[0]).toMatchObject({
      tenantId: "org",
      collectorId: "guest",
      target: { intent: "checkpoint", stepId: "contact" },
      lookups: [
        { path: ["vendor"], source: { id: "vendors", version: 1 }, selectedId: "local" },
        { path: ["addons"], source: { id: "vendors", version: 1 }, selectedId: "42" },
        { path: ["addons"], source: { id: "vendors", version: 1 }, selectedId: "SKU:addon" },
      ],
    });

    const finalize = {
      intent: "finalize",
      submission: captured.submission,
      idempotencyKey: "final",
    } as const;
    await expect(collector.submit(finalize)).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "invalid_lookup", path: ["backup"] }],
    });
    expect(await collector.getSubmissionView(captured.submission.id)).toMatchObject({
      submission: { ref: captured.submission, status: "draft" },
    });

    const corrected = {
      ...finalize,
      changes: { set: { addons: ["SKU:addon", "42"] }, clear: ["backup"] },
    };
    const finalized = await collector.submit(corrected);
    expect(finalized.status).toBe("finalized");
    await db.execute(sql`DELETE FROM ${schemaSql}.test_catalog`);
    const reordered = {
      ...corrected,
      changes: { ...corrected.changes, set: { addons: ["42", "SKU:addon"] } },
    };
    expect(await collector.submit(reordered)).toEqual({ ...finalized, replayed: true });
    expect(await unconfigured.getSubmissionForReview(finalized.submission.id)).toMatchObject({
      form: publication.ref,
      answers: { vendor: "local", addons: ["42", "SKU:addon"] },
    });
  });
});

it("verifies active checkpoint and finalized attachments in the submission transaction", async () => {
  await withSchema("text", async (_pool, db) => {
    await db.execute(sql`
      CREATE TABLE ${schemaSql}.test_upload (
        tenant_id text NOT NULL,
        id text NOT NULL,
        collector_id text NOT NULL,
        ready boolean NOT NULL,
        submission_id uuid,
        PRIMARY KEY (tenant_id, id)
      )
    `);
    await db.execute(sql`
      INSERT INTO ${schemaSql}.test_upload (tenant_id, id, collector_id, ready)
      VALUES ('org', 'file_owned', 'guest', true), ('org', 'file_pending', 'guest', false),
             ('org', 'file_other', 'other', true), ('another-org', 'file_foreign', 'guest', true)
    `);
    const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
    const unconfigured = createForms({ store, receiptSecret: secret }).forTenant("org");
    const targets: string[] = [];
    const service = createForms({
      store,
      receiptSecret: secret,
      async verifyAttachments({ tx, submission, tenantId, collectorId, target, attachments }) {
        targets.push(target.intent);
        for (const attachment of attachments) {
          for (const id of attachment.fileIds) {
            const claimed = await tx.execute(sql`
              UPDATE ${schemaSql}.test_upload
              SET submission_id = ${submission.id}
              WHERE tenant_id = ${tenantId} AND collector_id = ${collectorId} AND id = ${id}
                AND ready AND (submission_id IS NULL OR submission_id = ${submission.id})
              RETURNING id
            `);
            if (claimed.rows.length !== 1) throw new AcceptanceRefused("ATTACHMENT_UNAVAILABLE");
          }
        }
      },
    });
    const forms = service.forTenant("org");
    const form = await forms.createForm({
      key: "document-intake",
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "intake",
            checkpoint: true,
            fields: [
              { type: "boolean", id: "show", label: "Show other document" },
              {
                type: "attachment",
                id: "documents",
                label: "Documents",
                maxFiles: 2,
                required: true,
              },
              {
                type: "attachment",
                id: "optional",
                label: "Optional evidence",
                maxFiles: 1,
                visibleWhen: { field: "show", equals: true },
              },
            ],
          },
        ],
      },
    });
    const publication = await forms.publish({ form });
    const request = {
      form: publication.ref,
      intent: "save",
      checkpointStepId: "intake",
      answers: { show: false, documents: ["file_owned"], optional: ["file_other"] },
      idempotencyKey: "capture",
    } as const;

    await expect(unconfigured.forCollector("guest").submit(request)).rejects.toMatchObject({
      code: "ATTACHMENT_VERIFIER_REQUIRED",
    });
    const collector = forms.forCollector("guest");
    for (const unavailable of ["file_pending", "file_other", "file_foreign"]) {
      await expect(
        collector.submit({
          ...request,
          answers: { ...request.answers, documents: ["file_owned", unavailable] },
        }),
      ).rejects.toMatchObject({ code: "ACCEPTANCE_REFUSED", reason: "ATTACHMENT_UNAVAILABLE" });
    }
    const unclaimed = await db.execute<{ submission_id: string | null }>(sql`
      SELECT submission_id FROM ${schemaSql}.test_upload WHERE tenant_id = 'org' AND id = 'file_owned'
    `);
    expect(unclaimed.rows[0]?.submission_id).toBeNull();
    expect((await forms.listSubmissionsForReview({ formId: form.id })).items).toEqual([]);

    const checkpoint = await collector.submit(request);
    expect(checkpoint.checkpointStepId).toBe("intake");
    expect(await collector.submit(request)).toEqual({ ...checkpoint, replayed: true });
    const finish = {
      submission: checkpoint.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    } as const;
    const receipt = await collector.submit(finish);
    expect(await collector.submit(finish)).toEqual({ ...receipt, replayed: true });
    expect(targets).toEqual(["checkpoint", "checkpoint", "checkpoint", "checkpoint", "finalize"]);
    expect((await collector.getSubmission(receipt.submission.id))?.answers).toEqual({
      show: false,
      documents: ["file_owned"],
    });
  });
});

it("matches nested repeat predicates against one item and keeps filters stable across pages and export", async () => {
  await withSchema("text", async (_pool, db) => {
    const forms = createForms({
      receiptSecret: secret,
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
    }).forTenant("org");
    const form = await forms.createForm({
      key: "travel-intake",
      definition: {
        formatVersion: 1,
        fields: [{ type: "text", id: "trips", label: "Trip description" }],
      },
    });
    const previous = await forms.publish({ form });
    const collector = forms.forCollector("agent");
    await collector.submit({
      form: previous.ref,
      intent: "finalize",
      answers: { trips: "Legacy text field" },
      idempotencyKey: "legacy",
    });
    const updated = await forms.updateDefinition({
      form,
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "itinerary",
            fields: [
              {
                type: "repeat",
                id: "trips",
                label: "Trips",
                maxItems: 3,
                fields: [
                  {
                    type: "repeat",
                    id: "travelers",
                    label: "Travelers",
                    maxItems: 4,
                    fields: [
                      { type: "boolean", id: "assistance", label: "Assistance needed" },
                      { type: "text", id: "destination", label: "Destination" },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    const publication = await forms.publish({ form: updated });

    function traveler(id: string, assistance: boolean, destination: string) {
      return { id, values: { assistance, destination } };
    }

    function record(key: string, tripId: string, travelers: ReturnType<typeof traveler>[]) {
      return collector.submit({
        form: publication.ref,
        intent: "finalize",
        idempotencyKey: key,
        answers: { trips: [{ id: tripId, values: { travelers } }] },
      });
    }

    const first = await record("first", "outbound", [traveler("alex", true, "Tokyo Narita")]);
    const second = await record("second", "outbound", [traveler("sam", true, "Tokyo Haneda")]);
    await record("split", "outbound", [
      traveler("alex", true, "Osaka"),
      traveler("sam", false, "Tokyo Narita"),
    ]);
    await record("different-trip", "return", [traveler("alex", true, "Tokyo Narita")]);

    const path = [{ groupId: "trips", itemId: "outbound" }, { groupId: "travelers" }];
    const filters = [
      { fieldId: "assistance", op: "equals", value: true },
      { fieldId: "destination", op: "contains", value: "tokyo" },
    ] as const;
    const selection = {
      formId: form.id,
      repeatAnswers: [{ path, answers: filters }],
    };
    const page = await forms.listSubmissionsForReview({ ...selection, limit: 1 });
    if (!page.nextCursor) throw new Error("Expected another matching submission.");

    const following = await forms.listSubmissionsForReview({
      ...selection,
      repeatAnswers: [{ path, answers: [...filters].reverse() }],
      cursor: page.nextCursor,
      limit: 1,
    });
    expect([...page.items, ...following.items].map((item) => item.id).sort()).toEqual(
      [first.submission.id, second.submission.id].sort(),
    );
    expect(following.nextCursor).toBeNull();
    await expect(
      forms.listSubmissionsForReview({
        ...selection,
        repeatAnswers: [
          { path: [{ groupId: "trips" }, { groupId: "travelers" }], answers: filters },
        ],
        cursor: page.nextCursor,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    const matchingIds: string[] = [];
    expect(
      await forms.exportSubmissionsForReview(selection, {
        format: "ndjson",
        batchSize: 1,
        write(chunk) {
          matchingIds.push(JSON.parse(chunk).id);
        },
      }),
    ).toEqual({ count: 2 });
    expect(matchingIds.sort()).toEqual([first.submission.id, second.submission.id].sort());
    await expect(
      forms.listSubmissionsForReview({
        ...selection,
        repeatAnswers: [{ path, answers: [...filters, ...filters, ...filters] }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });
});

it("keeps time bounds pinned when a publication narrows its accepted hours", async () => {
  await withSchema("text", async (_pool, db) => {
    const forms = createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
      receiptSecret: secret,
    }).forTenant("ops");
    const window = {
      id: "arrival",
      label: "Arrival",
      type: "time",
      required: true,
      constraints: { min: "09:00", max: "17:00" },
    } as const;
    const form = await forms.createForm({
      key: "hours",
      definition: { formatVersion: 1, fields: [window] },
    });
    const first = await forms.publish({ form });
    const collector = forms.forCollector("respondent");
    const answers = { arrival: "09:00" };
    const draft = await collector.submit({
      form: first.ref,
      answers,
      intent: "save",
      idempotencyKey: "start",
    });
    const edited = await forms.updateDefinition({
      form,
      definition: {
        formatVersion: 1,
        fields: [{ ...window, constraints: { ...window.constraints, min: "10:00" } }],
      },
    });
    const second = await forms.publish({ form: edited });
    const oldView = await collector.getSubmissionView(draft.submission.id);
    expect(oldView?.publication).toMatchObject({
      ref: first.ref,
      definition: { fields: [window] },
    });
    expect(await collector.previewProgress({ form: second.ref, answers })).toMatchObject({
      canSave: false,
      draftIssues: [{ code: "out_of_range", path: ["arrival"] }],
    });
    await expect(
      collector.submit({
        form: second.ref,
        answers,
        intent: "finalize",
        idempotencyKey: "too-early",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ANSWERS",
      issues: [{ code: "out_of_range", path: ["arrival"] }],
    });
    const finalized = await collector.submit({
      submission: draft.submission,
      intent: "finalize",
      idempotencyKey: "finish",
    });
    expect(await collector.getSubmission(finalized.submission.id)).toMatchObject({
      form: first.ref,
      status: "finalized",
      answers,
    });
  });
});

it("filters ordered answers without rounding decimals, coercing numbers, or accepting invalid dates and times", async () => {
  await withSchema("text", async (_pool, db) => {
    const forms = createForms({
      receiptSecret: secret,
      store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
    }).forTenant("org");
    const form = await forms.createForm({
      key: "ordered-review",
      definition: {
        formatVersion: 1,
        fields: [
          { type: "text", id: "amount", label: "Legacy amount" },
          { type: "text", id: "count", label: "Legacy count" },
          { type: "text", id: "arrival", label: "Legacy date" },
          { type: "text", id: "arrivalTime", label: "Legacy time" },
        ],
      },
    });
    const previous = await forms.publish({ form });
    const collector = forms.forCollector("agent");
    for (const [key, arrival, arrivalTime] of [
      ["invalid-century", "1900-02-29", "00:61"],
      ["invalid-day", "1900-04-31", "05:00Z"],
    ] as const) {
      await collector.submit({
        form: previous.ref,
        intent: "finalize",
        idempotencyKey: key,
        answers: { amount: "not numeric", count: "10", arrival, arrivalTime },
      });
    }
    const updated = await forms.updateDefinition({
      form,
      definition: {
        formatVersion: 2,
        steps: [
          {
            id: "intake",
            fields: [
              { type: "decimal", id: "amount", label: "Amount", precision: 24, scale: 2 },
              { type: "number", id: "count", label: "Count" },
              { type: "date", id: "arrival", label: "Arrival" },
              { type: "time", id: "arrivalTime", label: "Arrival time" },
              {
                type: "repeat",
                id: "guests",
                label: "Guests",
                maxItems: 3,
                fields: [
                  { type: "decimal", id: "fare", label: "Fare", precision: 24, scale: 2 },
                  { type: "time", id: "departure", label: "Departure" },
                ],
              },
            ],
          },
        ],
      },
    });
    const current = await forms.publish({ form: updated });
    const below = await collector.submit({
      form: current.ref,
      intent: "finalize",
      idempotencyKey: "below",
      answers: {
        amount: "9007199254740993.10",
        count: 9,
        arrival: "2000-02-29",
        arrivalTime: "09:00",
      },
    });
    const above = await collector.submit({
      form: current.ref,
      intent: "finalize",
      idempotencyKey: "above",
      answers: {
        amount: "9007199254740993.11",
        count: 10,
        arrival: "2000-03-01",
        arrivalTime: "17:30",
        guests: [{ id: "one", values: { fare: "9007199254740993.11", departure: "17:30" } }],
      },
    });

    const base = { formId: form.id };
    const amount = {
      fieldId: "amount",
      op: "gt",
      valueType: "decimal",
      value: "9007199254740993.10",
    } as const;
    const count = { fieldId: "count", op: "gte", valueType: "number", value: 10 } as const;
    const arrival = {
      fieldId: "arrival",
      op: "lte",
      valueType: "date",
      value: "2000-03-01",
    } as const;
    expect(
      (await forms.listSubmissionsForReview({ ...base, answers: [amount] })).items,
    ).toMatchObject([{ id: above.submission.id }]);
    expect(
      (await forms.listSubmissionsForReview({ ...base, answers: [count] })).items,
    ).toMatchObject([{ id: above.submission.id }]);
    const dates = await forms.listSubmissionsForReview({ ...base, answers: [arrival] });
    expect(dates.items.map(({ id }) => id).sort()).toEqual(
      [below.submission.id, above.submission.id].sort(),
    );
    const morning = {
      fieldId: "arrivalTime",
      op: "lt",
      valueType: "time",
      value: "12:00",
    } as const;
    const morningPage = await forms.listSubmissionsForReview({ ...base, answers: [morning] });
    expect(morningPage.items.map(({ id }) => id)).toEqual([below.submission.id]);
    const write = vi.fn<(chunk: string) => void>();
    expect(
      await forms.exportSubmissionsForReview(
        { ...base, answers: [morning], answerPaths: ["arrivalTime"] },
        { format: "ndjson", write },
      ),
    ).toEqual({ count: 1 });
    expect(JSON.parse(write.mock.calls[0]?.[0] ?? "").answers).toEqual({ arrivalTime: "09:00" });
    const matching = await forms.listSubmissionsForReview({
      ...base,
      repeatAnswers: [
        {
          path: [{ groupId: "guests" }],
          answers: [
            { ...amount, fieldId: "fare" },
            { fieldId: "departure", op: "gte", valueType: "time", value: "17:30" },
          ],
        },
      ],
    });
    expect(matching.items).toMatchObject([{ id: above.submission.id }]);

    const inclusive = { ...amount, op: "gte" } as const;
    const first = await forms.listSubmissionsForReview({ ...base, answers: [inclusive], limit: 1 });
    if (!first.nextCursor) throw new Error("Expected a second exact decimal match.");
    const following = await forms.listSubmissionsForReview({
      ...base,
      answers: [{ ...inclusive, value: "9007199254740993.100" }],
      cursor: first.nextCursor,
    });
    expect(following.items).toHaveLength(1);
    await expect(
      forms.listSubmissionsForReview({
        ...base,
        answers: [{ ...arrival, value: "1900-02-29" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      forms.listSubmissionsForReview({
        ...base,
        answers: [{ ...morning, value: "24:00" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });
});

const previewUpgradeSql = `ALTER TABLE ${schema}.installation DROP COLUMN IF EXISTS schema_version;`;

/** The frozen preview install, moved from `forms` into this run's schema. */
async function previewInstallSql(tenantIdType: TenantIdType = "text"): Promise<string> {
  const preview = await readFile(
    new URL("fixtures/preview-schema-text.sql", import.meta.url),
    "utf8",
  );
  return preview
    .replaceAll("tenant_id text NOT NULL", `tenant_id ${tenantIdType} NOT NULL`)
    .replace("VALUES ('text', 1)", `VALUES ('${tenantIdType}', 1)`)
    .replaceAll(/\bforms\./g, `${schema}.`)
    .replace("CREATE SCHEMA forms;", `CREATE SCHEMA ${schema};`);
}

it("upgrades a preview install in place and records the baseline", async () => {
  const preview = await previewInstallSql();
  const pool = database();
  try {
    await pool.query(preview);
    // Seed the preview shape directly before installing the release columns.
    const ref = { id: crypto.randomUUID(), revisionId: crypto.randomUUID() };
    await pool.query(
      `INSERT INTO ${schema}.form (tenant_id,id,key,version,definition)
      VALUES ('org_1',$1,'registrations',1,$2)`,
      [ref.id, definition],
    );
    await pool.query(
      `INSERT INTO ${schema}.revision (tenant_id,form_id,id,definition)
      VALUES ('org_1',$1,$2,$3)`,
      [ref.id, ref.revisionId, definition],
    );
    await pool.query(
      `INSERT INTO ${schema}.collection (tenant_id,form_id,revision_id,acceptance)
      VALUES ('org_1',$1,$2,'open')`,
      [ref.id, ref.revisionId],
    );
    await pool.query(
      `UPDATE ${schema}.form SET published_revision_id=$2
      WHERE tenant_id='org_1' AND id=$1`,
      [ref.id, ref.revisionId],
    );
    const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema });
    await expect(store.checkSchema()).rejects.toMatchObject({ code: "SCHEMA_OUTDATED" });

    // Earlier preview instructions removed the column before calling migrateForms.
    await pool.query(previewUpgradeSql);
    const executor = fromPg(pool);

    // A baseline with another tenant type would record its checksum over text tables.
    await expect(
      migrateForms({ executor, tenantIdType: "uuid", schema, baseline: 1 }),
    ).rejects.toMatchObject({
      code: "SCHEMA_MISMATCH",
      details: { reason: "tenant_id_type", installed: "text", requested: "uuid" },
    });
    const ledger = await pool.query<{ exists: boolean }>(
      `SELECT to_regclass('${schema}.schema_migrations') IS NOT NULL AS exists`,
    );
    expect(ledger.rows).toEqual([{ exists: false }]);

    // Baseline with the tenant type the preview recorded.
    const installed = await executor.query(`SELECT tenant_id_type FROM ${schema}.installation`, []);
    const tenantIdType = (installed.rows[0] as { tenant_id_type: TenantIdType }).tenant_id_type;
    const result = await migrateForms({ executor, tenantIdType, schema, baseline: 1 });
    expect(result).toMatchObject({
      version: 1,
      applied: [],
      baselined: [{ version: 1 }],
    });
    await expect(store.checkSchema()).resolves.toBeUndefined();

    const forms = createForms({ store, receiptSecret: secret }).forTenant("org_1");
    const receipt = await forms.forCollector("upgraded").submit(submit(ref, "after"));
    expect(receipt).toMatchObject({ status: "finalized", replayed: false });
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

/** Every catalog object Forms installs in `name`, with the schema name replaced by `S`. */
async function catalogOf(pool: Pool, name: string) {
  const normalize = (rows: unknown[]) =>
    JSON.parse(
      JSON.stringify(rows).replaceAll(`\\"${name}\\"`, "S").replaceAll(name, "S"),
    ) as unknown;
  const read = async (text: string) => normalize((await pool.query(text, [name])).rows);
  return {
    columns: await read(`SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type,
        a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default, a.attidentity, a.attgenerated,
        a.attacl, co.collname AS collation
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_collation co ON co.oid = a.attcollation
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = $1 AND a.attnum > 0 AND NOT a.attisdropped
        AND c.relkind IN ('r', 'p', 'v', 'm') AND c.relname <> 'schema_migrations'
      ORDER BY 1, 2`),
    constraints:
      await read(`SELECT c.relname, k.conname, k.contype, pg_get_constraintdef(k.oid) AS def
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname <> 'schema_migrations' ORDER BY 1, 2, 4`),
    indexes: await read(`SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = $1 AND tablename <> 'schema_migrations' ORDER BY 1, 2`),
    triggers: await read(`SELECT t.tgname, pg_get_triggerdef(t.oid) AS def, t.tgenabled
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY 1`),
    functions: await read(`SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args,
        format_type(p.prorettype, NULL) AS returns, p.prosrc, p.proconfig, p.prosecdef,
        p.provolatile, p.proacl
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 ORDER BY 1, 2`),
    relations: await read(`SELECT c.relname, c.relkind, c.relacl, c.relrowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname NOT LIKE 'schema_migrations%' ORDER BY 1`),
    types: await read(`SELECT t.typname, t.typtype FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = $1 AND t.typtype NOT IN ('c', 'b') ORDER BY 1`),
    schema: await read(`SELECT nspacl FROM pg_namespace WHERE nspname = $1`),
    policies: await read(`SELECT c.relname, p.polname, p.polcmd, p.polpermissive, p.polroles,
        pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check
      FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 ORDER BY 1, 2`),
    sequences: await read(`SELECT sequencename, data_type::text, start_value, min_value, max_value,
        increment_by, cycle, cache_size
      FROM pg_sequences WHERE schemaname = $1 AND sequencename NOT LIKE 'schema_migrations%'
      ORDER BY 1`),
  };
}

it("refuses to baseline an unrelated populated schema as Forms", async () => {
  const pool = database();
  try {
    await pool.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.other (id int)`);
    await expect(
      migrateForms({ executor: fromPg(pool), schema, tenantIdType: "text", baseline: 1 }),
    ).rejects.toMatchObject({ code: "SCHEMA_MISMATCH" });
    const { rows } = await pool.query(
      `SELECT to_regclass('${schema}.schema_migrations') IS NULL AS no_ledger`,
    );
    expect(rows).toEqual([{ no_ledger: true }]);
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

it("rolls back the v1 ledger and preview changes when the installation is incomplete", async () => {
  const pool = database();
  try {
    await pool.query(await previewInstallSql());
    await pool.query(`DROP INDEX ${schema}.submission_review_outcome_order_idx`);
    await expect(
      migrateForms({ executor: fromPg(pool), tenantIdType: "text", schema, baseline: 1 }),
    ).rejects.toMatchObject({ code: "SCHEMA_MISMATCH" });
    const { rows } = await pool.query(`SELECT schema_version,
      to_regclass('${schema}.schema_migrations') IS NULL AS no_ledger,
      to_regclass('${schema}.submission_successor_idx') IS NULL AS no_successor
      FROM ${schema}.installation`);
    expect(rows).toEqual([{ schema_version: 1, no_ledger: true, no_successor: true }]);
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

it("leaves an upgraded preview install with the same catalog as a fresh install", async () => {
  const fresh = `${schema}_fresh`;
  const pool = database();
  try {
    await pool.query(await previewInstallSql());
    const executor = fromPg(pool);
    await migrateForms({ executor, tenantIdType: "text", schema, baseline: 1 });
    await migrateForms({ executor, tenantIdType: "text", schema: fresh });

    const upgraded = await catalogOf(pool, schema);
    const installed = await catalogOf(pool, fresh);
    for (const key of Object.keys(upgraded) as (keyof typeof upgraded)[]) {
      expect.soft(upgraded[key], key).toEqual(installed[key]);
    }
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

/** Runs authoring, a policy-guarded finalization, replay, review and erasure. */
async function exerciseStore<Tx>(store: PostgresFormsStore<Tx>, tenantId: string) {
  await store.checkSchema();
  const policy = createSingleResponsePolicy({ store, id: "single", version: 1 });
  const forms = createForms({ store, receiptSecret: secret, policies: [policy] }).forTenant(
    tenantId,
  );
  const form = await forms.createForm({
    key: "custom",
    definition,
    policy: { id: "single", version: 1 },
  });
  const published = await forms.publish({ form });
  const collector = forms.forCollector("respondent");
  const receipt = await collector.submit(submit(published.ref, "first"));
  await expect(collector.submit(submit(published.ref, "first"))).resolves.toEqual({
    ...receipt,
    replayed: true,
  });
  const page = await forms.listSubmissionsForReview({ formId: form.id });
  expect(page.items).toHaveLength(1);
  expect(await forms.eraseSubmission(receipt.submission.id)).toEqual({ erased: true });
}

it("keeps every query in a consumer-chosen schema", async () => {
  const custom = `Forms_Custom_${schema.slice("forms_it_".length)}`;
  const pool = database();
  try {
    await migrate({ executor: fromPg(pool), migrations: formsMigrations("text"), schema: custom });
    const defaultSchema = "SELECT to_regnamespace('forms') IS NOT NULL AS exists";
    const before = await pool.query<{ exists: boolean }>(defaultSchema);
    await exerciseStore(
      drizzleFormsStore(drizzle(pool), { tenantIdType: "text", schema: custom }),
      "a",
    );
    await exerciseStore(
      postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema: custom }),
      "b",
    );

    // No statement created the default `forms` schema.
    const after = await pool.query<{ exists: boolean }>(defaultSchema);
    expect(after.rows).toEqual(before.rows);
    expect(() =>
      postgresFormsStore(fromPg(pool), { tenantIdType: "text", schema: "public" }),
    ).toThrow(expect.objectContaining({ code: "INVALID_SCHEMA" }));
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${custom}" CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

it("serializes competing draft migrations and preserves erasure receipts after catalog removal", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, form, published } = await publish(db);
    const collector = forms.forCollector("migration");
    const original = await collector.submit({
      form: published.ref,
      answers: { name: "A" },
      intent: "save",
      idempotencyKey: "source",
    });
    const updated = await forms.updateDefinition({ form, definition });
    const target = await forms.publish({ form: updated });
    const migrateDraft = (idempotencyKey: string) =>
      collector.migrateDraft({
        from: original.submission,
        form: target.ref,
        answers: { name: "B" },
        idempotencyKey,
      });
    const contenders = await Promise.allSettled([migrateDraft("first"), migrateDraft("second")]);
    expect(contenders.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(contenders.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "STALE_REVISION" },
    });
    const count = await pool.query(
      `SELECT count(*)::int AS total FROM ${schema}.submission WHERE tenant_id='org_1' AND migrated_from_id=$1`,
      [original.submission.id],
    );
    expect(count.rows).toEqual([{ total: 1 }]);

    const archived = await forms.archiveForm({ form: updated });
    const purge = () => forms.purgeArchivedForm({ form: archived, limit: 1 });
    expect(await purge()).toEqual({ erased: 1, hasMore: true });
    expect(await purge()).toEqual({ erased: 1, hasMore: true });
    expect(await purge()).toEqual({ erased: 0, hasMore: false });
    expect(await forms.getEditableForm(form.id)).toBeNull();
    const tombstones = await pool.query(
      `SELECT submission_id,fingerprint FROM ${schema}.receipt WHERE tenant_id='org_1'`,
    );
    expect(tombstones.rows).toEqual([
      { submission_id: null, fingerprint: null },
      { submission_id: null, fingerprint: null },
    ]);
  });
});

it("keeps concurrent archive and reopen decisions consistent across connections", async () => {
  await withSchema("text", async (_pool, db) => {
    const { forms, form, published } = await publish(db);
    const [archived] = await Promise.allSettled([
      forms.archiveForm({ form }),
      forms.setAcceptance({ form: published.ref, acceptance: "open" }),
    ]);
    expect(archived.status).toBe("fulfilled");
    expect(await forms.getPublishedForm("registrations")).toBeNull();
    await expect(
      forms.forCollector("late").submit(submit(published.ref, "late")),
    ).rejects.toMatchObject({ code: "COLLECTION_CLOSED" });
  });
});

it("preserves exact decimal summaries and a flat export snapshot across concurrent updates", async () => {
  await withSchema("text", async (_pool, db) => {
    const { forms } = await publish(db);
    const form = await forms.createForm({
      key: "ledger",
      definition: defineForm({
        formatVersion: 1,
        fields: [{ id: "amount", label: "Amount", type: "decimal", precision: 22, scale: 2 }],
      }),
    });
    const { ref } = await forms.publish({ form });
    const collector = forms.forCollector("c");
    const first = await collector.submit({
      intent: "save",
      form: ref,
      answers: { amount: "9007199254740993.01" },
      idempotencyKey: "first",
    });
    await collector.submit({
      intent: "finalize",
      submission: first.submission,
      idempotencyKey: "finish",
    });
    await collector.submit({
      intent: "finalize",
      form: ref,
      answers: { amount: "9007199254740993.02" },
      idempotencyKey: "second",
    });
    const measure = { fieldId: "amount", valueType: "decimal" } as const;
    const query = {
      formId: ref.id,
      order: { by: measure, direction: "desc" },
      limit: 1,
      answerPaths: ["amount"],
    } as const;
    const page = await forms.querySubmissionsForReview(query);
    expect(page.items[0]?.answers.amount).toEqual("9007199254740993.02");
    if (!page.nextCursor || !page.items[0]?.finalizedAt) throw new Error();
    expect(
      (await forms.querySubmissionsForReview({ ...query, cursor: page.nextCursor })).items[0]
        ?.answers.amount,
    ).toBe("9007199254740993.01");
    expect(await forms.aggregateSubmissionsForReview({ formId: ref.id, measure })).toMatchObject({
      timed: 2,
      finalized: 2,
      values: { sum: "18014398509481986.03" },
    });
    expect(
      (
        await forms.aggregateSubmissionsForReview({
          formId: ref.id,
          finalizedFrom: page.items[0].finalizedAt,
        })
      ).total,
    ).toBeGreaterThan(0);
    let csv = "";
    let inserted = false;
    const exported = await forms.exportSubmissionsForReview(
      { formId: ref.id, answerPaths: ["amount"] },
      {
        format: "flat_csv",
        batchSize: 1,
        async write(chunk) {
          csv += chunk;
          if (inserted || !chunk.includes("900719925")) return;
          inserted = true;
          await collector.submit({
            form: ref,
            intent: "finalize",
            answers: { amount: "5555.00" },
            idempotencyKey: "third",
          });
          await forms.eraseSubmission(first.submission.id);
        },
      },
    );
    expect(exported.count).toBe(2);
    expect(csv).toContain("9007199254740993.01");
    expect(csv).not.toContain("5555.00");
  });
});

it("allows only one publisher of a shared field version and rolls back joined publications", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms } = await publish(db);
    const write = (label: string) =>
      forms.library.publish({
        key: "region",
        expectedVersion: 0,
        entry: { kind: "field", field: { id: "city", label, type: "text" } },
      });
    const attempts = await Promise.allSettled([write("City"), write("Town")]);
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find((a) => a.status === "rejected")).toMatchObject({
      reason: { code: "STALE_REVISION" },
    });
    const service = createForms({
      store: postgresFormsStore(fromPg(pool), { schema, tenantIdType: "text" }),
      receiptSecret: secret,
    });
    await expect(
      fromPg(pool).transaction(async (tx) => {
        const library = service.forTenant("org_1").inTransaction(tx).library;
        await library.publish({
          key: "region",
          expectedVersion: 1,
          entry: { kind: "field", field: { id: "city", label: "Place", type: "text" } },
        });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await forms.library.list()).toEqual({
      items: [{ key: "region", version: 1 }],
      nextAfter: null,
    });
  });
});

it("skips a migration source before tombstoning receipts when its successor is locked", async () => {
  await withSchema("text", async (pool, db) => {
    const { forms, form, published } = await publish(db);
    const collector = forms.forCollector("respondent");
    const initial = { ...submit(published.ref, "original"), intent: "save" } as const;
    const draft = await collector.submit(initial);
    const edited = await forms.updateDefinition({ form, definition });
    const next = await forms.publish({ form: edited });
    const moved = await collector.migrateDraft({
      form: next.ref,
      from: draft.submission,
      answers: initial.answers,
      idempotencyKey: "migration",
    });
    await pool.query(`UPDATE ${schema}.submission SET last_saved_at='2000-01-01' WHERE id=$1`, [
      draft.submission.id,
    ]);
    const abandoned = { formId: form.id, lastSavedBefore: "2001-01-01T00:00:00.000Z", limit: 2 };
    const held = await pool.connect();
    try {
      await held.query("BEGIN");
      const locked = await held.query(
        `SELECT id FROM ${schema}.submission WHERE id=$1 FOR UPDATE`,
        [moved.submission.id],
      );
      expect(locked.rowCount).toBe(1);
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
        const retention = forms.inTransaction(tx);
        expect(await retention.eraseAbandonedDrafts(abandoned)).toEqual({ erased: 0 });
        expect(await retention.eraseSubmissionBatch({ formId: form.id, limit: 2 })).toEqual({
          erased: 0,
          hasMore: true,
        });
        expect(
          await retention.eraseCollectorSubmissions({ collectorId: "respondent", limit: 2 }),
        ).toEqual({ erased: 0, hasMore: true });
      });
      expect(await collector.submit(initial)).toMatchObject({
        replayed: true,
        submission: draft.submission,
      });
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }
    expect(await forms.eraseAbandonedDrafts(abandoned)).toEqual({ erased: 1 });
    expect(await collector.getSubmission(draft.submission.id)).toBeNull();
    expect(await collector.getSubmission(moved.submission.id)).toMatchObject({
      ref: moved.submission,
      answers: initial.answers,
    });
    expect(await collector.getSubmission(moved.submission.id)).not.toHaveProperty("migratedFromId");
    await expect(collector.submit(initial)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
  });
});

it.each(["lookup", "retry"])(
  "returns the tombstone when erasure commits between receipt and submission reads during %s",
  async (action) => {
    await withSchema("text", async (_pool, db) => {
      const { forms, published } = await publish(db);
      const owner = forms.forCollector("respondent");
      const draft = await owner.submit({ ...submit(published.ref, "draft"), intent: "save" });
      const request = {
        submission: draft.submission,
        changes: { set: { name: "Revised" } },
        intent: "save",
        idempotencyKey: "race",
      } as const;
      const receipt = await owner.submit(request);
      const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
      let erased = false;
      const interleaved: FormsStore<Tx> = {
        ...store,
        transaction(work) {
          return store.transaction((session) =>
            work({
              ...session,
              async findReceipt(scope, key) {
                const found = await session.findReceipt(scope, key);
                if (!erased) {
                  await forms.eraseSubmission(receipt.submission.id);
                  erased = true;
                }
                return found;
              },
            }),
          );
        },
      };
      const collector = createForms({ store: interleaved, receiptSecret: secret })
        .forTenant("org_1")
        .forCollector("respondent");
      if (action === "retry") {
        await expect(collector.submit(request)).rejects.toMatchObject({
          code: "SUBMISSION_ERASED",
        });
        await expect(collector.submit({ ...request, idempotencyKey: "new" })).rejects.toMatchObject(
          { code: "NOT_FOUND" },
        );
      } else {
        expect(
          await collector.getSubmissionReceipt({
            form: published.ref,
            idempotencyKey: request.idempotencyKey,
          }),
        ).toEqual({ status: "erased" });
      }
      expect(erased).toBe(true);
    });
  },
);

it("passes the migrated lineage that will be persisted to the acceptance policy", async () => {
  await withSchema("text", async (_pool, db) => {
    let accepted: unknown;
    const policy = { id: "review", version: 1 };
    const { forms, published, form } = await publish(db, {
      ...policy,
      async accept(input) {
        accepted = input.submission;
      },
    });
    const collector = forms.forCollector("respondent");
    const draft = await collector.submit({ ...submit(published.ref, "draft"), intent: "save" });
    const edited = await forms.updateDefinition({ form, definition, policy });
    const target = await forms.publish({ form: edited });
    const moved = await collector.migrateDraft({
      form: target.ref,
      from: draft.submission,
      answers: { name: "Revised" },
      idempotencyKey: "moved",
    });
    const final = await collector.submit({
      submission: moved.submission,
      changes: {},
      intent: "finalize",
      idempotencyKey: "finished",
    });
    const stored = await collector.getSubmission(final.submission.id);
    expect(stored).toMatchObject({ migratedFromId: draft.submission.id });
    expect(accepted).toEqual(stored);
  });
});
