// How the engine reads the host's authorization decision, on PGlite.
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  createImports,
  defineImport,
  isImportsError,
  type ImportAuthorization,
  type ImportHost,
} from "../src/index.ts";
import { createTestImports, type TestImports } from "../src/testing.ts";

const definition = defineImport({
  revision: "v1",
  entities: { customer: { externalKey: "ID", columns: { name: "Name" } } },
});

const seen: ImportAuthorization[] = [];
/** What the next `authorize` call answers; tests set it before each call. */
let answer: unknown = true;
// Typed loosely so tests can return decisions a careless host might produce.
const host = {
  async authorize(input: ImportAuthorization) {
    seen.push(input);
    return answer;
  },
  async lookup() {
    return null;
  },
  async inspect() {
    return { action: "create" };
  },
  async write() {
    return { id: "1", revision: "1" };
  },
} as unknown as ImportHost<typeof definition>;

const sources = () => [
  {
    file: "c.csv",
    entity: "customer" as const,
    bytes: (async function* () {
      yield new TextEncoder().encode("ID,Name\nC1,Ada\n");
    })(),
  },
];

let database: TestImports;
beforeAll(async () => {
  database = await createTestImports({ schema: "imports_authorization" });
});
afterAll(() => database.close());

const client = (tenantId: string, actorId = "operator") =>
  createImports({ store: database.store, definition, host }).forTenant(tenantId, { actorId });

async function caught(promise: Promise<unknown>) {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

test("only true allows; every other decision denies", async () => {
  answer = true;
  await client("t-truthy").stage("run", sources());
  for (const decision of [{ allowed: true }, 1, "yes", {}, undefined, null, false]) {
    answer = decision;
    const error = await caught(client("t-truthy").report("run"));
    expect(isImportsError(error, "RUN_NOT_FOUND")).toBe(true);
  }
  answer = true;
});

test("a reason that is not a short code is recorded as null", async () => {
  answer = true;
  await client("t-reason").stage("run", sources());
  for (const [reason, recorded] of [
    ["not_member", "not_member"],
    [{ secret: "token-123" }, null],
    ["Denied for ada@example.com", null],
    ["a".repeat(65), null],
    ["Upper", null],
    [42, null],
  ] as const) {
    answer = { allowed: false, reason };
    const error = await caught(client("t-reason").report("run"));
    expect(isImportsError(error, "RUN_NOT_FOUND")).toBe(true);
    expect((error as Error).cause).toMatchObject({
      details: { operation: "read", reason: recorded },
    });
    expect(JSON.stringify(error)).not.toContain("token-123");
  }
  answer = true;
});

test("inTransaction keeps the actor, and a denial writes nothing and leaves the host transaction open", async () => {
  answer = true;
  const imports = client("t-tx", "tx-actor");
  await imports.stage("run", sources());
  const before = await imports.report("run");
  seen.length = 0;
  answer = { allowed: false, reason: "nope" };
  const result = await database.executor.transaction(async (tx) => {
    const error = await caught(imports.inTransaction(tx).preview("run"));
    const { rows } = await tx.query<{ one: number }>("select 1 as one", []);
    return { error, rows };
  });
  answer = true;
  expect(seen.map((input) => input.actor)).toEqual([{ tenantId: "t-tx", actorId: "tx-actor" }]);
  expect(isImportsError(result.error, "RUN_NOT_FOUND")).toBe(true);
  expect(result.rows).toEqual([{ one: 1 }]);
  expect(await imports.report("run")).toEqual(before);
});

test("tenants sharing a run ID each see only their own rows", async () => {
  // Regression: the earlier isolation test used a run ID only one tenant had, so the run
  // lookup refused it before any row query's tenant predicate was reached.
  answer = true;
  const file = (name: string, text: string) => ({
    file: name,
    entity: "customer" as const,
    bytes: (async function* () {
      yield new TextEncoder().encode(text);
    })(),
  });
  const a = client("t-share-a");
  const b = client("t-share-b");
  await a.stage("shared-run", [file("a.csv", "ID,Name\nA1,Ada\n")]);
  await b.stage("shared-run", [file("b.csv", "ID,Name\nB1,Bo\nB2,Cy\n")]);
  for (const [imports, own, rows] of [
    [a, "a.csv", 1],
    [b, "b.csv", 2],
  ] as const) {
    const other = own === "a.csv" ? "b.csv" : "a.csv";
    expect(await imports.preview("shared-run")).toEqual({
      create: rows,
      update: 0,
      unchanged: 0,
      rejected: 0,
    });
    const page = await imports.rows({ runId: "shared-run" });
    expect(page.items.map((row) => row.source.file)).toEqual(Array(rows).fill(own));
    const reported = await imports.reportPage({ runId: "shared-run" });
    expect(reported.items.map((row) => row.source.file)).toEqual(Array(rows).fill(own));
    expect((await imports.report("shared-run")).source).toBe(rows);
    expect(await imports.row({ runId: "shared-run", file: own, row: 2 })).not.toBeNull();
    expect(await imports.row({ runId: "shared-run", file: other, row: 2 })).toBeNull();
    expect(await imports.reconcile("shared-run")).toEqual({ status: "reconciled" });
  }
});
