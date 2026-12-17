# @makerkit/forms-testing

Test support for applications built on `@makerkit/forms`. `createTestForms()` installs Forms into an in-memory PGlite database and returns a ready service, so unit tests run without Docker. Install it with `@electric-sql/pglite` as dev dependencies. `@makerkit/forms` and `@makerkit/forms-postgres` are peer dependencies, so your tests and the helper share one copy of each and `instanceof` checks such as `error instanceof PostgresStorageError` hold. It is a separate package so the core and adapter packages carry no PGlite peer.

```sh
pnpm add -D @makerkit/forms-testing @electric-sql/pglite
```

```ts
import { defineForm } from "@makerkit/forms";
import { createTestForms } from "@makerkit/forms-testing";

const { forms, close } = await createTestForms();
try {
  const tenant = forms.forTenant("org_1");
  const form = await tenant.createForm({
    key: "contact",
    definition: defineForm({
      formatVersion: 1,
      fields: [{ id: "name", label: "Name", type: "text", required: true }],
    }),
  });
  const published = await tenant.publish({ form });
  const receipt = await tenant.forCollector("respondent").submit({
    form: published.ref,
    answers: { name: "Ada" },
    intent: "finalize",
    idempotencyKey: "first",
  });
  console.log(receipt.status);
} finally {
  await close();
}
```

`createTestForms()` returns:

| Field      | Use                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `forms`    | The service, wired to the real PostgreSQL store.                                                              |
| `store`    | The store, for building policies or a second service.                                                         |
| `executor` | The database executor, for assertions on stored rows and for `executor.transaction` with `inTransaction(tx)`. |
| `close()`  | Frees the database. Call it in `afterEach` or `afterAll`.                                                     |

Pass `tenantIdType`, `schema`, `policies`, or any other `createForms` option to match production. `tenantIdType` defaults to `text`, so any string works as a tenant ID, and `receiptSecret` defaults to a test-only value. `policies` also accepts a function of the store, for policies that need it:

```ts
import { createSingleResponsePolicy } from "@makerkit/forms";
import { createTestForms } from "@makerkit/forms-testing";

const { forms, executor, close } = await createTestForms({
  tenantIdType: "uuid",
  policies: (store) => [createSingleResponsePolicy({ store, id: "one-response", version: 1 })],
});
try {
  const tenant = forms.forTenant("7f9c2d1e-4b3a-4c5d-8e6f-0a1b2c3d4e5f");
  console.log((await tenant.listForms()).items); // []

  const { rows } = await executor.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM forms.submission",
    [],
  );
  console.log(rows[0]?.count); // 0
} finally {
  await close();
}
```

PGlite runs one session, so prove concurrency and isolation against real PostgreSQL. It boots in a few seconds, so raise the test timeout for suites that create it. Never use this package at runtime.
