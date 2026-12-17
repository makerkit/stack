// A consumer-style test: an app wires `createImports` to `createTestImports` and its own
// record table, the way a host's unit tests would.
import { sqlSession } from "@makerkit/stack-kit/sql";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  createImports,
  defineImport,
  isImportsError,
  type EntityName,
  type ImportHost,
  type ImportsErrorCode,
} from "../src/index.ts";
import { createTestImports, type TestImports } from "../src/testing.ts";

const definition = defineImport({
  revision: "support-v1",
  entities: {
    customer: { externalKey: "Requester ID", columns: { name: "Name" } },
    ticket: {
      externalKey: "Ticket ID",
      columns: { subject: "Subject" },
      links: { requester: { entity: "customer", column: "Requester ID" } },
    },
  },
});

/** Every authorization request the host saw, in order. */
const authorizations: { tenantId: string; actorId: string; operation: string; runId: string }[] =
  [];

/** A failure inside the host's permission check: not a denial, so it must propagate. */
class PermissionStoreDown extends Error {}

const host: ImportHost<typeof definition> = {
  async authorize({ actor, operation, runId }) {
    authorizations.push({ ...actor, operation, runId });
    if (actor.actorId === "broken") throw new PermissionStoreDown("Permission store down.");
    // A viewer may stage runs for review but not preview, apply or read them.
    if (actor.actorId === "viewer" && operation !== "stage") {
      return { allowed: false, reason: "viewer_only" };
    }
    if (actor.actorId === "outsider") return false;
    return true;
  },
  async lookup({ tx, tenantId, identity }) {
    const { rows } = await tx.query<{ id: string; revision: string }>(
      `select id::text, revision::text from app.records
       where tenant_id = $1 and entity = $2 and external_key = $3`,
      [tenantId, identity.entity, identity.key],
    );
    return rows[0] ?? null;
  },
  async inspect(context) {
    const label = context.entity === "ticket" ? context.values.subject : context.values.name;
    if (!label.trim()) return { action: "rejected", reason: "REQUIRED", field: "label" };
    return { action: context.current ? "unchanged" : "create" };
  },
  async write({ tx, tenantId, identity, values, entity }) {
    const label = entity === "ticket" ? values.subject : values.name;
    const { rows } = await tx.query<{ id: string; revision: string }>(
      `insert into app.records (tenant_id, entity, external_key, label) values ($1, $2, $3, $4)
       returning id::text, revision::text`,
      [tenantId, identity.entity, identity.key, label],
    );
    return rows[0]!;
  },
};

function csv(file: string, entity: EntityName<typeof definition>, text: string) {
  return {
    file,
    entity,
    bytes: (async function* () {
      yield new TextEncoder().encode(text);
    })(),
  };
}

const sources = () => [
  csv("customers.csv", "customer", "Requester ID,Name\nC1,Ada\nC2,\n"),
  csv("tickets.csv", "ticket", "Ticket ID,Subject,Requester ID\nT1,Reset,C1\nT2,Billing,C2\n"),
];

let database: TestImports;
beforeAll(async () => {
  database = await createTestImports({ schema: "imports_test" });
  await database.executor.query(
    `create schema app;
     create table app.records (
       tenant_id text not null, entity text not null, external_key text not null,
       id bigint generated always as identity, revision bigint not null default 1,
       label text not null, primary key (tenant_id, entity, external_key))`,
    [],
  );
});
afterAll(() => database.close());

function client(tenantId: string, actorId = database.actor.actorId) {
  return createImports({ store: database.store, definition, host }).forTenant(tenantId, {
    actorId,
  });
}

async function code(promise: Promise<unknown>): Promise<ImportsErrorCode | "resolved"> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    if (isImportsError(error)) return error.code;
    throw error;
  }
}

test("stages, previews and commits a run with typed host values on PGlite", async () => {
  const imports = client("tenant-a");
  expect(await imports.stage("run-1", sources())).toEqual({ rows: 4 });
  expect(await imports.preview("run-1")).toEqual({
    create: 2,
    update: 0,
    unchanged: 0,
    rejected: 2,
  });
  expect(await imports.runBatch({ runId: "run-1", checkpoint: 0, size: 3 })).toEqual({
    status: "running",
    checkpoint: 3,
  });
  expect(await imports.runBatch({ runId: "run-1", checkpoint: 3, size: 3 })).toEqual({
    status: "complete",
    checkpoint: 4,
  });
  expect((await imports.report("run-1")).counts).toEqual({
    created: 2,
    updated: 0,
    unchanged: 0,
    rejected: 2,
    pending: 0,
  });
  expect(await imports.reconcile("run-1")).toEqual({ status: "reconciled" });
  expect((await imports.row({ runId: "run-1", file: "customers.csv", row: 3 }))?.result).toEqual({
    outcome: "rejected",
    diagnostic: { code: "HOST_REJECTED", reason: "REQUIRED", field: "label" },
  });
  expect((await imports.row({ runId: "run-1", file: "tickets.csv", row: 3 }))?.result).toEqual({
    outcome: "rejected",
    diagnostic: { code: "PARENT_REJECTED", field: "requester" },
  });
});

test("a checkpoint another worker already moved returns stale with the current checkpoint", async () => {
  // Regression: the stale branch returned the run's raw status, e.g. { status: "running" }.
  const imports = client("tenant-stale");
  await imports.stage("run", sources());
  await imports.preview("run");
  await imports.runBatch({ runId: "run", checkpoint: 0, size: 1 });
  expect(await imports.runBatch({ runId: "run", checkpoint: 0, size: 1 })).toEqual({
    status: "stale",
    current: 1,
  });
  expect((await imports.report("run")).attempts).toBe(1);
});

test("expected refusals throw ImportsError with stable codes", async () => {
  const imports = client("tenant-errors");
  expect(await code(imports.report("missing"))).toBe("RUN_NOT_FOUND");
  await imports.stage("run", sources());
  expect(await code(imports.stage("run", sources()))).toBe("RUN_EXISTS");
  expect(await code(imports.runBatch({ runId: "run", checkpoint: 0, size: 1 }))).toBe(
    "PREVIEW_REQUIRED",
  );
  expect(await code(imports.runBatch({ runId: "run", checkpoint: 0, size: 0 }))).toBe(
    "INVALID_INPUT",
  );
  expect(await code(imports.rows({ runId: "run", cursor: "not-a-cursor" }))).toBe("INVALID_INPUT");
  expect(await code(imports.stage("other", [csv("a.csv", "customer", "Name\nAda\n")]))).toBe(
    "CSV_HEADER_INVALID",
  );
  const changed = createImports({
    store: database.store,
    definition: { ...definition, revision: "support-v2" },
    host,
  }).forTenant("tenant-errors", database.actor);
  expect(await code(changed.preview("run"))).toBe("DEFINITION_CHANGED");
  expect(() => client("")).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
});

test("authorize receives the forTenant actor and the operation of every call", async () => {
  const imports = client("tenant-actor", "operator");
  authorizations.length = 0;
  await imports.stage("run", sources());
  await imports.preview("run");
  await imports.runBatch({ runId: "run", checkpoint: 0, size: 10 });
  await imports.report("run");
  await imports.reconcile("run");
  await imports.reportPage({ runId: "run" });
  await imports.rows({ runId: "run" });
  await imports.row({ runId: "run", file: "customers.csv", row: 2 });
  const actor = { tenantId: "tenant-actor", actorId: "operator", runId: "run" };
  expect(authorizations).toEqual(
    ["stage", "preview", "commit", "read", "read", "read", "read", "read"].map((operation) => ({
      ...actor,
      operation,
    })),
  );
  expect(database.actor).toEqual({ actorId: "test-actor" });
});

test("forTenant refuses a missing or invalid actorId with INVALID_INPUT", () => {
  const imports = createImports({ store: database.store, definition, host });
  for (const [actor, reason] of [
    [undefined, "not_string"],
    [{}, "not_string"],
    [{ actorId: "" }, "empty"],
    [{ actorId: "a\u0000b" }, "control_character"],
  ] as const) {
    expect(() => imports.forTenant("tenant", actor as unknown as { actorId: string })).toThrow(
      expect.objectContaining({
        name: "ImportsError",
        code: "INVALID_INPUT",
        details: { path: "actorId", reason },
      }),
    );
  }
});

test("a denied operation on a run throws RUN_NOT_FOUND with the reason on its cause", async () => {
  const operator = client("tenant-denied", "operator");
  await operator.stage("run", sources());
  const before = await operator.report("run");
  const viewer = client("tenant-denied", "viewer");
  for (const [operation, attempt] of [
    ["preview", () => viewer.preview("run")],
    ["commit", () => viewer.runBatch({ runId: "run", checkpoint: 0, size: 10 })],
    ["read", () => viewer.report("run")],
    ["read", () => viewer.rows({ runId: "run" })],
  ] as const) {
    const error = await attempt().then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(isImportsError(error, "RUN_NOT_FOUND")).toBe(true);
    expect((error as Error).cause).toMatchObject({
      name: "ImportsError",
      code: "FORBIDDEN",
      details: { operation, reason: "viewer_only" },
    });
    // The cause, with the host's reason, stays out of serialized errors.
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      name: "ImportsError",
      code: "RUN_NOT_FOUND",
      message: "Import run not found.",
      details: {},
      retryable: false,
    });
  }
  // Nothing was planned or applied.
  expect(await operator.report("run")).toEqual(before);
  expect((await operator.rows({ runId: "run" })).items.every((row) => row.preview === null)).toBe(
    true,
  );
});

test("a denied stage throws FORBIDDEN and creates no run", async () => {
  const outsider = client("tenant-denied-stage", "outsider");
  const error = await outsider.stage("run", sources()).then(
    () => null,
    (rejection: unknown) => rejection,
  );
  expect(isImportsError(error, "FORBIDDEN")).toBe(true);
  expect((error as Error).cause).toMatchObject({
    code: "FORBIDDEN",
    details: { operation: "stage", reason: null },
  });
  expect(await code(client("tenant-denied-stage").report("run"))).toBe("RUN_NOT_FOUND");
});

test("an error the authorize hook throws propagates unchanged and writes nothing", async () => {
  const broken = client("tenant-broken", "broken");
  const error = await broken.stage("run", sources()).then(
    () => null,
    (rejection: unknown) => rejection,
  );
  expect(error).toBeInstanceOf(PermissionStoreDown);
  expect(await code(client("tenant-broken").report("run"))).toBe("RUN_NOT_FOUND");
});

test("pages receipts with opaque cursors", async () => {
  const imports = client("tenant-pages");
  await imports.stage("run", sources());
  const first = await imports.rows({ runId: "run", limit: 3 });
  expect(first.items.map((row) => row.ordinal)).toEqual([1, 2, 3]);
  expect(first.nextCursor).toEqual(expect.any(String));
  const second = await imports.reportPage({ runId: "run", limit: 3, cursor: first.nextCursor });
  expect(second.items.map((row) => row.ordinal)).toEqual([4]);
  expect(second.nextCursor).toBeNull();
  expect(second.report.counts.pending).toBe(4);
  const unchanged = await imports.reportPage({
    runId: "run",
    ifReportVersion: second.version,
  });
  expect(unchanged.report).toBeNull();
});

test("runBatch outside READ COMMITTED throws ImportsError UNSUPPORTED_ISOLATION", async () => {
  // Regression: the kit's StackError escaped unwrapped, so isImportsError did not match it.
  const imports = client("tenant-isolation");
  await imports.stage("run", sources());
  await imports.preview("run");
  const refused = database.store.executor.transaction(async (tx) => {
    await tx.query("set transaction isolation level repeatable read", []);
    return imports.inTransaction(tx).runBatch({ runId: "run", checkpoint: 0, size: 1 });
  });
  expect(await code(refused)).toBe("UNSUPPORTED_ISOLATION");
  expect((await imports.report("run")).checkpoint).toBe(0);
});

test("a root executor cannot be used for joined writes", () => {
  expect(() => client("tenant-root").inTransaction(database.executor)).toThrowError(
    expect.objectContaining({
      code: "INVALID_INPUT",
      details: { path: "tx", reason: "not_a_transaction" },
    }),
  );
});

test("a transaction wrapper cannot silently lose the shared session identity", async () => {
  const imports = client("tenant-wrapper");
  await database.executor.transaction(async (tx) => {
    const wrapper = { query: tx.query.bind(tx) };
    expect(() => imports.inTransaction(wrapper)).toThrowError(
      expect.objectContaining({ code: "UNIDENTIFIED_SESSION" }),
    );
  });
});

test.each([true, false])(
  "a caught staging error frees the run ID (driver savepoints: %s)",
  async (native) => {
    const imports = client(`tenant-bad-header-${native}`);
    await database.executor.transaction(async (tx) => {
      const bound = imports.inTransaction(
        native ? tx : { [sqlSession]: tx[sqlSession], query: tx.query.bind(tx) },
      );
      const staged = bound.stage("run", [
        csv("first.csv", "customer", "Requester ID,Name\nC1,Ada\n"),
        csv("second.csv", "customer", "Requester ID,Missing\nC2,Ben\n"),
      ]);
      expect(await code(staged)).toBe("CSV_HEADER_INVALID");
      await bound.stage("unrelated", sources());
    });
    expect(await code(imports.report("run"))).toBe("RUN_NOT_FOUND");
    expect(await imports.reconcile("unrelated")).toEqual({ status: "reconciled" });
    expect(await imports.stage("run", sources())).toEqual({ rows: 4 });
  },
);

test("joins a host transaction with inTransaction and rolls back with it", async () => {
  const imports = client("tenant-tx");
  await expect(
    database.store.executor.transaction(async (tx) => {
      await imports.inTransaction(tx).stage("run", sources());
      throw new Error("host rollback");
    }),
  ).rejects.toThrow("host rollback");
  expect(await code(imports.report("run"))).toBe("RUN_NOT_FOUND");
});
