import {
  domainFields,
  createForms,
  createSingleResponsePolicy,
  defineForm,
  isFormsError,
} from "@makerkit/forms";
import type { FormsClient } from "@makerkit/forms";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  isPostgresStorageError,
  PostgresStorageError,
  postgresFormsStore,
} from "@makerkit/forms-postgres";
import { isStackError } from "@makerkit/stack-kit";
import { createTestForms } from "../src/index.ts";
import type { TestForms } from "../src/index.ts";

const contact = defineForm({
  formatVersion: 1,
  fields: [
    { id: "name", label: "Name", type: "text", required: true },
    { id: "age", label: "Age", type: "number" },
  ],
});

let current: TestForms | undefined;

async function setup(options: Parameters<typeof createTestForms>[0] = {}) {
  current = await createTestForms(options);
  return current;
}

afterEach(async () => {
  await current?.close();
  current = undefined;
});

async function publishContact(tenant: FormsClient<SqlExecutor>) {
  const form = await tenant.createForm({ key: "contact", definition: contact });
  return tenant.publish({ form });
}

describe("createTestForms", () => {
  it("finalizes, replays and lists a submission without Docker", async () => {
    const { forms } = await setup();
    const tenant = forms.forTenant("org_1");
    const published = await publishContact(tenant);
    const collector = tenant.forCollector("respondent");
    const request = {
      form: published.ref,
      answers: { name: "Ada", age: 36 },
      intent: "finalize",
      idempotencyKey: "first",
    } as const;

    const receipt = await collector.submit(request);
    expect(receipt).toMatchObject({ status: "finalized", replayed: false });
    await expect(collector.submit(request)).resolves.toEqual({ ...receipt, replayed: true });

    const page = await tenant.listSubmissionsForReview({ formId: published.ref.id });
    expect(page.items.map((item) => item.id)).toEqual([receipt.submission.id]);
    expect((await tenant.getSubmissionForReview(receipt.submission.id))?.answers).toEqual({
      name: "Ada",
      age: 36,
    });
  });

  it("keeps tenants apart", async () => {
    const { forms } = await setup();
    const published = await publishContact(forms.forTenant("org_1"));

    expect(await forms.forTenant("org_2").getPublishedForm("contact")).toBeNull();
    await expect(
      forms
        .forTenant("org_2")
        .forCollector("respondent")
        .submit({
          form: published.ref,
          answers: { name: "Ada" },
          intent: "finalize",
          idempotencyKey: "cross-tenant",
        }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a reused idempotency key with a different request", async () => {
    const { forms } = await setup();
    const tenant = forms.forTenant("org_1");
    const published = await publishContact(tenant);
    const collector = tenant.forCollector("respondent");
    const base = { form: published.ref, intent: "finalize", idempotencyKey: "same" } as const;

    await collector.submit({ ...base, answers: { name: "Ada" } });
    const error = await collector
      .submit({ ...base, answers: { name: "Grace" } })
      .catch((failure: unknown) => failure);

    expect(isFormsError(error, "IDEMPOTENCY_CONFLICT")).toBe(true);
  });

  it("reports invalid answers by path and code", async () => {
    const { forms } = await setup();
    const tenant = forms.forTenant("org_1");
    const published = await publishContact(tenant);

    const error = await tenant
      .forCollector("respondent")
      .submit({
        form: published.ref,
        answers: { age: 36 },
        intent: "finalize",
        idempotencyKey: "missing-name",
      })
      .catch((failure: unknown) => failure);

    expect(isFormsError(error, "INVALID_ANSWERS")).toBe(true);
    expect(error).toMatchObject({ issues: [{ path: ["name"], code: "required" }] });
  });

  it("builds policies that need the store", async () => {
    const { forms } = await setup({
      policies: (store) => [createSingleResponsePolicy({ store, id: "single", version: 1 })],
    });
    const tenant = forms.forTenant("org_1");
    const form = await tenant.createForm({
      key: "once",
      definition: contact,
      policy: { id: "single", version: 1 },
    });
    const published = await tenant.publish({ form });
    const collector = tenant.forCollector("respondent");
    const submit = (idempotencyKey: string) =>
      collector.submit({
        form: published.ref,
        answers: { name: "Ada" },
        intent: "finalize",
        idempotencyKey,
      });

    await submit("first");
    await expect(submit("second")).rejects.toMatchObject({
      code: "ACCEPTANCE_REFUSED",
      reason: "RESPONSE_ALREADY_FINALIZED",
    });
  });

  it("runs in a consumer-chosen schema", async () => {
    const { forms, executor } = await setup({ schema: "app_forms", tenantIdType: "uuid" });
    const tenant = forms.forTenant("8d2c7f5e-6a43-4a43-9a0b-2f1d4f3c8e11");
    await publishContact(tenant);

    const { rows } = await executor.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "app_forms".form',
      [],
    );
    expect(rows).toEqual([{ count: 1 }]);
  });

  it("joins a host transaction and rolls back with it", async () => {
    const { forms, executor } = await setup();
    const tenant = forms.forTenant("org_1");

    await expect(
      executor.transaction(async (tx) => {
        await tenant.inTransaction(tx).createForm({ key: "rolled-back", definition: contact });
        throw new Error("host failure");
      }),
    ).rejects.toThrow("host failure");

    expect(await tenant.listForms()).toEqual({ items: [], nextCursor: null });
  });

  it("types createForm and updateDefinition as definitions", async () => {
    const { forms } = await setup();
    const tenant = forms.forTenant("org_1");
    const form = await tenant.createForm({ key: "typed", definition: contact });

    // @ts-expect-error A definition must be a Forms definition, not an arbitrary value.
    const wrong = tenant.updateDefinition({ form, definition: 42 });
    await expect(wrong).rejects.toMatchObject({ code: "INVALID_DEFINITION" });
  });
});

describe("checkSchema", () => {
  it("reports an unmigrated schema as SCHEMA_MISMATCH instead of a storage error", async () => {
    const { executor } = await setup();
    const unmigrated = postgresFormsStore(executor, { tenantIdType: "text", schema: "absent" });

    await expect(unmigrated.checkSchema()).rejects.toMatchObject({
      name: "FormsError",
      code: "SCHEMA_MISMATCH",
      details: { reason: "installation_missing" },
    });

    await executor.query("CREATE SCHEMA absent", []);
    await expect(unmigrated.checkSchema()).rejects.toMatchObject({
      code: "SCHEMA_MISMATCH",
      details: { reason: "installation_missing" },
    });
  });

  it("passes on a mixed-case bigint install", async () => {
    const { store } = await setup({ schema: "Mixed_Case", tenantIdType: "bigint" });
    await expect(store.checkSchema()).resolves.toBeUndefined();
  });
});

it("answers SUBMISSION_ERASED to a retried write whose existing draft was erased", async () => {
  const { forms } = await setup();
  const tenant = forms.forTenant("org_1");
  const published = await publishContact(tenant);
  const collector = tenant.forCollector("respondent");
  const created = await collector.submit({
    form: published.ref,
    answers: { name: "Ada" },
    intent: "save",
    idempotencyKey: "create",
  });
  const update = {
    submission: created.submission,
    changes: { set: { name: "Ada Lovelace" } },
    intent: "save",
    idempotencyKey: "update",
  } as const;
  await collector.submit(update);
  await tenant.eraseSubmission(created.submission.id);

  // The key's receipt was erased with the draft, so the retry learns of the erasure.
  await expect(collector.submit(update)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
  // A key that never committed still meets a missing draft.
  await expect(collector.submit({ ...update, idempotencyKey: "fresh" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  // Another collector's lookup of the same key finds nothing to replay or erase.
  await expect(tenant.forCollector("someone-else").submit(update)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

it("reports a SQLSTATE only for PostgreSQL errors, not for Node system error codes", async () => {
  const failing = (error: Error) =>
    postgresFormsStore(
      {
        query: () => Promise.reject(error),
        transaction: () => Promise.reject(error),
      },
      { tenantIdType: "text" },
    ).checkSchema();
  const brokenPipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32 });
  const serialization = Object.assign(new Error("could not serialize access"), {
    code: "40001",
    severity: "ERROR",
  });

  const system = await failing(brokenPipe).catch((failure: unknown) => failure);
  expect(isPostgresStorageError(system, "STORAGE_FAILURE")).toBe(true);
  expect(system).toMatchObject({
    sqlState: undefined,
    details: { operation: "transaction" },
    retryable: false,
    cause: brokenPipe,
  });

  const database = await failing(new Error("wrapped", { cause: serialization })).catch(
    (failure: unknown) => failure,
  );
  expect(database).toMatchObject({
    sqlState: "40001",
    details: { operation: "transaction", sqlState: "40001" },
    retryable: true,
  });
  expect(JSON.parse(JSON.stringify(database))).not.toHaveProperty("cause");
});

it("raises database failures as a PostgresStorageError with a stable code and no SQL", async () => {
  const { forms, executor } = await setup();
  const tenant = forms.forTenant("org_1");
  const form = await tenant.createForm({ key: "contact", definition: contact });
  const published = await tenant.publish({ form });
  await executor.query(
    "ALTER TABLE forms.submission ADD CONSTRAINT reject_submission CHECK (false) NOT VALID",
    [],
  );

  const error = await tenant
    .forCollector("respondent")
    .submit({
      form: published.ref,
      answers: { name: "private answer" },
      intent: "finalize",
      idempotencyKey: "storage",
    })
    .catch((failure: unknown) => failure);

  expect(error).toBeInstanceOf(PostgresStorageError);
  expect(isStackError(error, "STORAGE_FAILURE")).toBe(true);
  expect(error).toMatchObject({
    name: "PostgresStorageError",
    code: "STORAGE_FAILURE",
    details: { operation: "statement", sqlState: "23514" },
    retryable: false,
  });
  expect(JSON.stringify(error)).not.toContain("private answer");
});

it("applies tighter budgets to new writes without breaking earlier publications or retries", async () => {
  const receiptSecret = "forms-test-shared-secret-for-limits-32";
  const { forms, store } = await setup({ receiptSecret });
  const original = forms.forTenant("tenant");
  const form = await original.createForm({ key: "old", definition: contact });
  const publication = await original.publish({ form });
  const draft = await original.createForm({ key: "pending", definition: contact });
  const tenant = createForms<SqlExecutor>({
    store,
    receiptSecret,
    limits: { fields: 1 },
  }).forTenant("tenant");
  const error = {
    code: "INVALID_DEFINITION",
    issues: [{ code: "invalid", reason: "limit_fields", path: ["fields"] }],
  };
  await expect(tenant.createForm({ key: "new", definition: contact })).rejects.toMatchObject(error);
  await expect(tenant.updateDefinition({ form, definition: contact })).rejects.toMatchObject(error);
  await expect(tenant.publish({ form: draft })).rejects.toMatchObject(error);
  await expect(tenant.publish({ form })).resolves.toEqual(publication);
  await expect(
    tenant.forCollector("c").submit({
      form: publication.ref,
      answers: { name: "Ada", age: 36 },
      intent: "finalize",
      idempotencyKey: "first",
    }),
  ).resolves.toMatchObject({ status: "finalized" });
});

it("uses the same derived row answers for preview, signed finalization and review", async () => {
  const { forms } = await setup();
  const tenant = forms.forTenant("a");
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "order",
        fields: [
          {
            id: "items",
            type: "repeat",
            label: "Items",
            maxItems: 5,
            fields: [
              { id: "price", label: "Price", type: "decimal", precision: 10, scale: 2 },
              { id: "qty", label: "Quantity", type: "decimal", precision: 3, scale: 0 },
              {
                id: "line",
                label: "Line",
                type: "calculated_decimal",
                precision: 14,
                scale: 2,
                formula: {
                  op: "multiply",
                  left: { op: "field", field: "price" },
                  right: { op: "field", field: "qty" },
                },
              },
            ],
          },
          {
            id: "total",
            label: "Total",
            type: "calculated_decimal",
            precision: 16,
            scale: 2,
            formula: { op: "sum", group: "items", field: "line" },
          },
        ],
      },
    ],
  });
  const form = await tenant.createForm({ key: "order", definition });
  const { ref } = await tenant.publish({ form });
  const collector = tenant.forCollector("c");
  const answers = { items: [{ id: "one", values: { price: "0.10", qty: "3" } }] };
  const { submission } = await collector.submit({
    intent: "save",
    form: ref,
    answers,
    idempotencyKey: "save",
  });
  expect((await tenant.getSubmissionForReview(submission.id))?.answers).toEqual(answers);
  await expect(
    collector.submit({
      intent: "save",
      submission,
      changes: { items: [{ op: "update", group: "items", itemId: "one", clear: ["line"] }] },
      idempotencyKey: "clear",
    }),
  ).rejects.toMatchObject({
    code: "INVALID_ANSWERS",
    issues: [{ code: "read_only", path: ["items", "one", "line"] }],
  });
  const preview = await collector.previewFinalization({ submission });
  expect(preview.answers).toMatchObject({ items: [{ values: { line: "0.30" } }], total: "0.30" });
  const command = {
    intent: "finalize",
    submission,
    idempotencyKey: "final",
    expectedPreviewToken: preview.token,
  } as const;
  const receipt = await collector.submit(command);
  expect((await tenant.getSubmissionForReview(receipt.submission.id))?.answers).toEqual(
    preview.answers,
  );
  await expect(collector.submit(command)).resolves.toMatchObject({ replayed: true });
});

it("versions lifecycle changes, keeps revision identities and never silently reopens archives", async () => {
  const { forms } = await setup();
  const tenant = forms.forTenant("org");
  const form = await tenant.createForm({ key: "old", definition: contact });
  const published = await tenant.publish({ form });
  const collector = tenant.forCollector("c");
  const command = {
    form: published.ref,
    intent: "finalize",
    idempotencyKey: "save",
    answers: { name: "a" },
  } as const;
  const receipt = await collector.submit(command);
  const renamed = await tenant.renameForm({ form, key: "New%Survey" });
  expect(await tenant.getPublishedForm("old")).toBeNull();
  expect((await tenant.getPublishedForm("New%Survey"))?.ref).toEqual(published.ref);
  await expect(tenant.archiveForm({ form })).rejects.toMatchObject({ code: "STALE_REVISION" });
  const copy = await tenant.duplicateForm({ form: renamed, key: "new_other" });
  expect(await tenant.getEditableForm(copy.id)).toMatchObject({
    definition: contact,
    publishedRef: null,
  });
  await expect(tenant.renameForm({ form: copy, key: "New%Survey" })).rejects.toMatchObject({
    code: "FORM_KEY_TAKEN",
  });
  const archived = await tenant.archiveForm({ form: renamed });
  expect(await tenant.getPublishedForm("New%Survey")).toBeNull();
  expect(
    (await tenant.listForms({ state: "archived", search: "new%" })).items.map((item) => item.ref),
  ).toEqual([archived]);
  expect((await tenant.listForms({ state: "active" })).items.map((item) => item.ref)).toEqual([
    copy,
  ]);
  await expect(
    tenant.setAcceptance({ form: published.ref, acceptance: "open" }),
  ).rejects.toMatchObject({ code: "COLLECTION_CLOSED" });
  await expect(tenant.publish({ form: archived })).rejects.toMatchObject({
    code: "COLLECTION_CLOSED",
  });
  await expect(collector.submit(command)).resolves.toEqual({ ...receipt, replayed: true });
  await expect(forms.forTenant("other").restoreForm({ form: archived })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const restored = await tenant.restoreForm({ form: archived });
  expect(restored.version).toBe(archived.version + 1);
  expect(await tenant.getPublishedForm("New%Survey")).toMatchObject({
    ref: published.ref,
    acceptance: "closed",
  });
  await tenant.setAcceptance({ form: published.ref, acceptance: "open" });
  expect(await tenant.getPublishedForm("New%Survey")).toMatchObject({ acceptance: "open" });
});

it("enforces collection windows for previews and writes, preserving manual closure", async () => {
  const { forms } = await setup();
  const tenant = forms.forTenant("org");
  const { ref: form } = await publishContact(tenant);
  const collector = tenant.forCollector("c");
  const answers = { name: "test" };
  const { submission } = await collector.submit({
    form,
    intent: "save",
    answers,
    idempotencyKey: "draft",
  });
  const opensAt = "2099-01-01T00:00:00.000Z";
  const closesAt = "2001-01-01T00:00:00.000Z";
  await expect(tenant.setCollectionWindow({ form, opensAt, closesAt })).rejects.toMatchObject({
    code: "INVALID_REQUEST",
  });
  await tenant.setCollectionWindow({ form, opensAt });
  expect((await tenant.listRevisions({ formId: form.id })).items[0]).toMatchObject({
    acceptance: "closed",
    opensAt,
  });
  await expect(collector.previewProgress({ form, answers })).rejects.toMatchObject({
    code: "COLLECTION_CLOSED",
  });
  await tenant.setCollectionWindow({ form, closesAt });
  await expect(
    collector.submit({ submission, intent: "finalize", idempotencyKey: "late" }),
  ).rejects.toMatchObject({ code: "COLLECTION_CLOSED" });
  await tenant.setAcceptance({ form, acceptance: "closed" });
  await tenant.setCollectionWindow({ form });
  await expect(collector.previewFinalization({ submission })).rejects.toMatchObject({
    code: "COLLECTION_CLOSED",
  });
  await tenant.setAcceptance({ form, acceptance: "open" });
  await expect(collector.previewFinalization({ submission })).resolves.toMatchObject({ answers });
});

it("moves a draft forward exactly once and keeps revision history separate", async () => {
  const { forms } = await setup();
  const tenant = forms.forTenant("org");
  const form = await tenant.createForm({ key: "current", definition: contact });
  const first = await tenant.publish({ form });
  const collector = tenant.forCollector("alice");
  const draft = await collector.submit({
    form: first.ref,
    answers: { name: "Ada" },
    intent: "save",
    idempotencyKey: "initial",
  });
  const next = await tenant.updateDefinition({ form, definition: contact });
  const target = await tenant.publish({ form: next, closeEarlierRevisions: true });
  const migration = {
    from: draft.submission,
    form: target.ref,
    answers: { name: "Ada", age: 28 },
    idempotencyKey: "move",
  };
  await expect(tenant.forCollector("bob").migrateDraft(migration)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    collector.migrateDraft({ ...migration, answers: { foo: true } }),
  ).rejects.toMatchObject({ code: "INVALID_ANSWERS" });
  const migrated = await collector.migrateDraft(migration);
  expect(migrated.submission.id).not.toBe(draft.submission.id);
  const resume = () => collector.listSubmissions({ formId: form.id, status: "draft", limit: 1 });
  expect(await resume()).toMatchObject({ items: [{ ref: migrated.submission }], nextCursor: null });
  expect(await collector.getSubmission(migrated.submission.id)).toMatchObject({
    answers: migration.answers,
    migratedFromId: draft.submission.id,
  });
  expect(await collector.getSubmission(draft.submission.id)).toMatchObject({
    superseded: true,
    form: first.ref,
    answers: { name: "Ada" },
  });
  expect(await collector.migrateDraft(migration)).toEqual({ ...migrated, replayed: true });
  await expect(
    collector.migrateDraft({ ...migration, idempotencyKey: "again" }),
  ).rejects.toMatchObject({ code: "STALE_REVISION" });
  await tenant.setAcceptance({ form: first.ref, acceptance: "open" });
  await expect(
    collector.submit({ submission: draft.submission, intent: "finalize", idempotencyKey: "old" }),
  ).rejects.toMatchObject({ code: "STALE_REVISION" });
  await expect(
    collector.submit({
      submission: migrated.submission,
      intent: "finalize",
      idempotencyKey: "new",
    }),
  ).resolves.toMatchObject({ status: "finalized" });
  expect((await resume()).items).toEqual([]);
  expect((await collector.listSubmissions({ formId: form.id })).items).toMatchObject([
    { status: "finalized" },
  ]);
});

it("resumes an archived form purge in bounded batches and tombstones each receipt", async () => {
  const { forms } = await setup();
  const tenant = forms.forTenant("org");
  const form = await tenant.createForm({ key: "retiring", definition: contact });
  const { ref } = await tenant.publish({ form });
  const collector = tenant.forCollector("c");
  const command = {
    form: ref,
    answers: { name: "Redacted" },
    intent: "finalize",
    idempotencyKey: "one",
  } as const;
  await collector.submit(command);
  await collector.submit({ ...command, idempotencyKey: "two" });
  await expect(tenant.purgeArchivedForm({ form })).rejects.toMatchObject({
    code: "INVALID_REQUEST",
  });
  const archived = await tenant.archiveForm({ form });
  const options = { form: archived, limit: 1 };
  expect(await tenant.purgeArchivedForm(options)).toEqual({ erased: 1, hasMore: true });
  await expect(tenant.restoreForm({ form: archived })).rejects.toMatchObject({
    code: "COLLECTION_CLOSED",
  });
  expect(await tenant.purgeArchivedForm(options)).toEqual({ erased: 1, hasMore: false });
  expect(await tenant.purgeArchivedForm(options)).toEqual({ erased: 0, hasMore: false });
  expect(await tenant.getEditableForm(form.id)).toBeNull();
  await expect(collector.submit(command)).rejects.toMatchObject({ code: "SUBMISSION_ERASED" });
});

it("paginates typed review answers with ties and missing values, and binds cursors to the projection", async () => {
  const { forms } = await setup();
  const tenant = forms.forTenant("org");
  const { ref: form } = await publishContact(tenant);
  const collector = tenant.forCollector("c");
  const ids: string[] = [];
  for (const [index, age] of [10, 2, 2, undefined].entries()) {
    const receipt = await collector.submit({
      form,
      answers: { name: "private", ...(age !== undefined && { age }) },
      intent: "finalize",
      idempotencyKey: String(index),
    });
    ids.push(receipt.submission.id);
  }
  const query = {
    formId: form.id,
    limit: 1,
    answerPaths: ["age"],
    order: { by: { fieldId: "age", valueType: "number" }, direction: "asc" },
  } as const;
  const first = await tenant.querySubmissionsForReview(query);
  const cursor = first.nextCursor;
  if (!cursor) throw new Error();
  expect(first.items[0]?.answers).toEqual({ age: 2 });
  expect(Object.keys(cursor).sort()).toEqual(["id", "signature", "version"]);
  await expect(
    tenant.querySubmissionsForReview({ ...query, cursor, answerPaths: ["name"] }),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(
    forms.forTenant("another").querySubmissionsForReview({ ...query, cursor }),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const rest = await tenant.querySubmissionsForReview({ ...query, cursor, limit: 10 });
  const all = [...first.items, ...rest.items];
  expect(all.map((row) => row.answers)).toEqual([{ age: 2 }, { age: 2 }, { age: 10 }, {}]);
  expect(new Set(all.map((row) => row.id))).toEqual(new Set(ids));
  expect(all.every((row) => row.finalizedAt !== null)).toBe(true);
  expect(
    (await tenant.querySubmissionsForReview({ formId: form.id })).items.every(
      (row) => Object.keys(row.answers).length === 0,
    ),
  ).toBe(true);
  const aggregate = await tenant.aggregateSubmissionsForReview({
    formId: form.id,
    measure: { fieldId: "age", valueType: "number" },
    anyAnswers: [
      { fieldId: "age", op: "equals", value: 10 },
      { fieldId: "age", op: "equals", value: 2 },
    ],
  });
  expect(aggregate).toMatchObject({
    total: 3,
    finalized: 3,
    timed: 3,
    values: { count: 3, sum: "14", min: "2", max: "10" },
  });
  await tenant.eraseSubmission(cursor.id);
  await expect(tenant.querySubmissionsForReview({ ...query, cursor })).rejects.toMatchObject({
    code: "STALE_REVISION",
  });
});

it("streams only requested CSV leaves with stable nested row identity and spreadsheet-safe text", async () => {
  const { forms } = await setup();
  const tenant = forms.forTenant("org");
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "start",
        fields: [
          { id: "label", type: "text", label: "Label" },
          {
            id: "contacts",
            type: "repeat",
            label: "Contacts",
            maxItems: 3,
            fields: [
              { id: "secret", type: "text", label: "Other" },
              {
                id: "orders",
                type: "repeat",
                label: "Orders",
                maxItems: 4,
                fields: [{ id: "amount", type: "number", label: "Amount" }],
              },
            ],
          },
        ],
      },
    ],
  });
  const form = await tenant.createForm({ key: "csv", definition });
  const published = await tenant.publish({ form });
  const { submission } = await tenant.forCollector("c").submit({
    form: published.ref,
    intent: "finalize",
    idempotencyKey: "one",
    answers: {
      label: '=A1,"x"',
      contacts: [
        {
          id: "abc",
          values: { secret: "omitted", orders: [{ id: "def", values: { amount: 123 } }] },
        },
      ],
    },
  });
  let main = "";
  const streams = new Map<string, string>();
  const result = await tenant.exportSubmissionsForReview(
    { formId: form.id, answerPaths: ["label", ["contacts", "orders", "amount"]] },
    {
      format: "flat_csv",
      write(chunk) {
        main += chunk;
      },
      writeRepeat(path, chunk) {
        const key = path.join(".");
        streams.set(key, (streams.get(key) ?? "") + chunk);
      },
    },
  );
  expect(result).toEqual({ count: 1 });
  expect(main).toContain(`"'=A1,""x"""`);
  expect(main).toContain(submission.id);
  expect(streams.get("contacts")).toContain('"abc","1"');
  expect(streams.get("contacts.orders")).toContain('"abc","1","def","1","123"');
  expect(main + [...streams.values()].join("")).not.toContain("omitted");
});

it("filters, measures and exports normalized custom scalars only on request", async () => {
  const { forms } = await setup({ customFields: domainFields });
  const tenant = forms.forTenant("org");
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "a",
        fields: [
          {
            id: "rate",
            label: "Rate",
            type: "custom",
            extension: "percentage",
            projection: "number",
            version: 1,
            config: null,
          },
          {
            id: "tel",
            label: "Phone",
            type: "custom",
            extension: "phone_e164",
            projection: "text",
            version: 1,
            config: null,
          },
        ],
      },
    ],
  });
  const created = await tenant.createForm({ key: "rates", definition });
  const { ref: form } = await tenant.publish({ form: created });
  for (const rate of [15, 5]) {
    await tenant.forCollector("visitor").submit({
      form,
      intent: "finalize",
      idempotencyKey: "rate-" + rate,
      answers: {
        rate: { type: "custom", value: rate },
        tel: { type: "custom", value: "+1 (234) 567-8901" },
      },
    });
  }
  const measure = { fieldId: "rate", valueType: "number", customValue: true } as const;
  const filter = { ...measure, op: "gte", value: 10 } as const;
  const result = await tenant.aggregateSubmissionsForReview({
    formId: form.id,
    measure,
    answers: [filter],
  });
  expect(result).toMatchObject({ total: 1, values: { sum: "15" } });
  const page = await tenant.querySubmissionsForReview({
    formId: form.id,
    answerPaths: ["rate"],
    order: { by: measure, direction: "asc" },
    answers: [{ fieldId: "tel", customValue: true, op: "contains", value: "1234" }],
  });
  expect(page.items.map((row) => row.answers)).toEqual(
    [5, 15].map((value) => ({ rate: { type: "custom", value } })),
  );
  expect(
    (
      await tenant.querySubmissionsForReview({
        formId: form.id,
        answers: [{ fieldId: "rate", op: "equals", value: 15 }],
      })
    ).items,
  ).toHaveLength(0);
  let csv = "";
  await tenant.exportSubmissionsForReview(
    { formId: form.id, answerPaths: ["tel"] },
    {
      format: "flat_csv",
      write(chunk) {
        csv += chunk;
      },
    },
  );
  expect(csv).toContain('"\'+12345678901"');
});

it("pins shared questions and option sets across tenants, upgrades and draft resumes", async () => {
  const { forms } = await setup();
  const team = forms.forTenant("one");
  const { library } = team;
  const field = await library.publish({
    key: "work",
    expectedVersion: 0,
    entry: { kind: "field", field: { id: "email", type: "email", label: "Work", required: true } },
  });
  const options = [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
  ];
  const old = await library.publish({
    key: "regions",
    expectedVersion: 0,
    entry: { kind: "options", options },
  });
  const blueprint = {
    formatVersion: 2,
    steps: [
      {
        id: "contact",
        fields: [
          { type: "library", ref: field, id: "workEmail" },
          { type: "choice", id: "region", label: "Region", options: old },
          {
            type: "repeat",
            id: "people",
            label: "People",
            maxItems: 2,
            fields: [{ type: "library", ref: field }],
          },
        ],
      },
    ],
  } as const;
  const first = await library.resolve(blueprint);
  const created = await team.createForm({ key: "contact", definition: first });
  const published = await team.publish({ form: created });
  const person = team.forCollector("person");
  const draft = await person.submit({
    form: published.ref,
    intent: "save",
    answers: { region: "a" },
    idempotencyKey: "draft",
  });
  const latest = await library.publish({
    key: "regions",
    expectedVersion: 1,
    entry: { kind: "options", options: [{ id: "c", label: "C" }, options[1]!] },
  });
  expect(await library.get({ key: "regions" })).toMatchObject({ ref: latest });
  expect(await library.get(old)).toMatchObject({ entry: { options } });
  expect(await library.list({ limit: 1 })).toEqual({ items: [latest], nextAfter: "regions" });
  expect(await library.list({ after: "regions" })).toEqual({ items: [field], nextAfter: null });
  expect(await library.resolve(blueprint)).toEqual(first);
  expect(
    await library.resolve({
      formatVersion: 1,
      fields: [{ type: "choice", id: "region", label: "Region", options: latest }],
    }),
  ).toMatchObject({ fields: [{ options: [{ id: "c" }, { id: "b" }] }] });
  expect((await person.getSubmissionView(draft.submission.id))?.publication.definition).toEqual(
    published.definition,
  );
  expect(
    await person.submit({
      submission: draft.submission,
      intent: "finalize",
      changes: { set: { workEmail: "user@example.org" } },
      idempotencyKey: "finish",
    }),
  ).toMatchObject({ status: "finalized" });
  const other = forms.forTenant("two").library;
  expect(await other.get(old)).toBeNull();
  expect(await other.list()).toEqual({ items: [], nextAfter: null });
  await expect(other.resolve(blueprint)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    library.resolve({ formatVersion: 1, fields: [{ type: "library", ref: old }] }),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(
    library.publish({ key: "regions", expectedVersion: 5, entry: { kind: "options", options } }),
  ).rejects.toMatchObject({ code: "STALE_REVISION" });
  await expect(
    library.publish({
      key: "regions",
      expectedVersion: 2,
      entry: { kind: "options", options: [options[0]!, options[0]!] },
    }),
  ).rejects.toMatchObject({ code: "INVALID_DEFINITION" });
});

it("derives live filters from a draft row and passes them to transactional verification", async () => {
  const { forms } = await setup({
    loadLookup: async ({ path, source, parameters, tenantId, collectorId }) => {
      if (
        tenantId !== "team" ||
        collectorId !== "employee" ||
        source.id !== "teams" ||
        source.version !== 3 ||
        path[1] !== "second"
      )
        return { options: [] };
      return { options: [{ id: "team-" + parameters.region, label: "Engineering" }] };
    },
    verifyLookups: async ({ lookups }) => {
      for (const ref of lookups) {
        if (ref.selectedId !== "team-" + ref.parameters?.region)
          throw new Error("Team out of scope");
      }
    },
  });
  const tenant = forms.forTenant("team");
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "staff",
        fields: [
          {
            type: "repeat",
            id: "people",
            label: "People",
            maxItems: 4,
            fields: [
              {
                type: "choice",
                id: "office",
                label: "Office",
                options: [
                  { id: "a", label: "A" },
                  { id: "b", label: "B" },
                ],
              },
              {
                type: "lookup",
                id: "team",
                label: "Team",
                source: { id: "teams", version: 3 },
                bindings: [{ field: "office", parameter: "region" }],
              },
            ],
          },
        ],
      },
    ],
  });
  const form = await tenant.createForm({ key: "staff", definition });
  const published = await tenant.publish({ form });
  const collector = tenant.forCollector("employee");
  const answers = {
    people: [
      { id: "first", values: { office: "a", team: "team-a" } },
      { id: "second", values: { office: "b", team: "team-b" } },
    ],
  };
  const draft = await collector.submit({
    form: published.ref,
    answers,
    intent: "save",
    idempotencyKey: "start",
  });
  const target = { submission: draft.submission, changes: {} };
  const query = { target, path: ["people", "second", "team"], query: "" };
  expect(await collector.searchLookup(query)).toEqual({
    options: [{ id: "team-b", label: "Engineering" }],
  });
  await expect(tenant.forCollector("other").searchLookup(query)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const changed = {
    ...target,
    changes: { set: { people: [{ id: "second", values: { office: "a", team: "team-b" } }] } },
  };
  expect(await collector.searchLookup({ ...query, target: changed })).toEqual({
    options: [{ id: "team-a", label: "Engineering" }],
  });
  await expect(
    collector.submit({ ...changed, intent: "finalize", idempotencyKey: "fail" }),
  ).rejects.toThrow("Team out of scope");
  await expect(
    collector.submit({ ...target, intent: "finalize", idempotencyKey: "success" }),
  ).resolves.toMatchObject({ status: "finalized" });
});

it("keeps opaque multi-lookup IDs in projected answers and exports", async () => {
  const { forms } = await setup({ verifyLookups: async () => {} });
  const tenant = forms.forTenant("team");
  const products = {
    type: "multi_lookup",
    id: "products",
    label: "Products",
    source: { id: "inventory", version: 1 },
  } as const;
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "items",
        fields: [
          products,
          {
            type: "repeat",
            id: "rows",
            label: "Rows",
            maxItems: 2,
            fields: [products, { type: "text", id: "notes", label: "Notes" }],
          },
        ],
      },
    ],
  });
  const form = await tenant.createForm({ key: "order", definition });
  const { ref } = await tenant.publish({ form });
  const ids = ["123", "sku:a", "x".repeat(90)];
  const answers = {
    products: ids,
    rows: [{ id: "r1", values: { products: ids, notes: "omitted" } }],
  };
  await tenant
    .forCollector("buyer")
    .submit({ form: ref, answers, intent: "finalize", idempotencyKey: "ok" });
  const query = {
    formId: form.id,
    answerPaths: ["products", ["rows", "products"]],
    answers: [{ fieldId: "products", op: "includes", value: "123" }],
    repeatAnswers: [
      {
        path: [{ groupId: "rows" }],
        answers: [{ fieldId: "products", op: "includes", value: "sku:a" }],
      },
    ],
  } as const;
  const expected = { products: ids, rows: [{ id: "r1", values: { products: ids } }] };
  const page = await tenant.querySubmissionsForReview(query);
  expect(page.items[0]?.answers).toEqual(expected);
  for (const format of ["csv", "ndjson", "flat_csv"] as const) {
    let body = "";
    await tenant.exportSubmissionsForReview(query, {
      format,
      write(chunk) {
        body += chunk;
      },
      writeRepeat(_path, chunk) {
        body += chunk;
      },
    });
    expect(body).not.toContain("omitted");
    if (format === "ndjson") expect(JSON.parse(body).answers).toEqual(expected);
    else for (const id of ids) expect(body.split('"' + id + '"')).toHaveLength(3);
  }
});
