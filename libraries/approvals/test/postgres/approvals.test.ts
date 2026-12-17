import { readFileSync } from "node:fs";
import { migrate } from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createApprovals, isApprovalsError } from "../../src/index.ts";
import type { ApprovalsStore, HistoryPage } from "../../src/index.ts";
import { migrations, postgresApprovalsStore } from "../../src/postgres.ts";
import { describeSchema, upgradeSql } from "../fixtures/catalog.ts";
import { databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";

const definitions = {
  refund: { decisions: ["approved", "declined"] },
  access: { decisions: ["accepted", "needs_context"] },
} as const;

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

/** Resolves once the session named `applicationName` waits on a lock. */
async function waitUntilBlocked(
  observer: TransactionalSqlExecutor,
  applicationName: string,
  settled: () => boolean,
): Promise<void> {
  // Deterministic barrier: poll PostgreSQL until the session reports a lock wait. A test
  // timeout only flags a stall; it proves nothing.
  for (;;) {
    if (settled()) throw new Error(`${applicationName} finished instead of waiting on a lock`);
    const { rows } = await observer.query(
      `SELECT 1 FROM pg_catalog.pg_stat_activity
       WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [applicationName],
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Remembers whether `promise` settled, without changing its outcome. */
function track<T>(promise: Promise<T>) {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  promise.then(mark, mark);
  return { promise, settled: () => settled };
}

describeWithDatabase("Approvals on PostgreSQL", () => {
  const janitor = new SchemaJanitor();
  const sessions: pg.Pool[] = [];
  let pool: pg.Pool;
  let executor: TransactionalSqlExecutor;

  /** An independent single-connection session, named so pg_stat_activity can find it. */
  function session(applicationName: string): TransactionalSqlExecutor {
    const sessionPool = new pg.Pool({
      connectionString: databaseUrl,
      application_name: applicationName,
      max: 1,
    });
    sessions.push(sessionPool);
    return fromPg(sessionPool);
  }

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 6 });
    executor = fromPg(pool);
  });
  afterAll(async () => {
    await janitor.drop(executor);
    await Promise.all([pool, ...sessions].map((each) => each.end()));
  });

  test("independent workflows keep decision and assignment history with tenant isolation", async () => {
    const schema = janitor.name("Approvals_Custom");
    await migrate({ executor, migrations, schema });

    let allowRequesterRead = true;
    const reading = Promise.withResolvers<void>();
    const assigned = Promise.withResolvers<void>();
    const service = createApprovals({
      store: postgresApprovalsStore(executor, { schema }),
      definitions,
      async authorize({ actor, operation, approval }) {
        if (operation === "read" && actor.actorId === "temporary-reader") {
          reading.resolve();
          await assigned.promise;
          return approval?.assigneeId === null;
        }
        return operation !== "read" || actor.actorId !== "requester" || allowRequesterRead;
      },
    });
    const approvals = service.forTenant("team");
    const ref = { type: "refund", subjectId: "order-1", subjectVersion: "v2" } as const;
    const first = await approvals.request({ ...ref, key: "request", actorId: "requester" });
    expect(first.status).toBe("created");
    const [one, two] = await Promise.all([
      approvals.request({ ...ref, key: "request", actorId: "requester" }),
      approvals.request({ ...ref, key: "request", actorId: "requester" }),
    ]);
    expect(one.status).toBe("duplicate");
    expect(two.approval.id).toBe(first.approval.id);
    expect(
      isApprovalsError(
        await rejection(
          approvals.request({ ...ref, subjectVersion: "v3", key: "request", actorId: "requester" }),
        ),
        "KEY_CONFLICT",
      ),
    ).toBe(true);

    const command = {
      type: "refund",
      subjectId: "order-1",
      approvalId: first.approval.id,
      expectedRevision: 0,
      key: "approve",
      decision: "approved",
    } as const;
    expect(
      isApprovalsError(
        await rejection(approvals.decide({ ...command, actorId: "requester" })),
        "FORBIDDEN",
      ),
    ).toBe(true);
    await approvals.assign({
      ...command,
      assigneeId: "reviewer",
      actorId: "manager",
      key: "assign",
    });
    expect((await approvals.decide({ ...command, actorId: "reviewer" })).status).toBe("stale");
    expect(
      isApprovalsError(
        await rejection(approvals.decide({ ...command, actorId: "other", expectedRevision: 1 })),
        "FORBIDDEN",
      ),
    ).toBe(true);

    // Two concurrent decisions on independent connections. The holder decides and keeps its
    // transaction open; the waiter must block on the approval's row lock (FOR UPDATE) before it
    // reads and authorizes, so once the holder commits it sees the committed decision.
    const decision = { ...command, actorId: "reviewer", expectedRevision: 1 } as const;
    const declined = { ...decision, decision: "declined", key: "decline" } as const;
    const holderSession = session(`${schema}_holder`);
    const waiterName = `${schema}_waiter`;
    const waiterSession = session(waiterName);
    const onSession = (sessionExecutor: TransactionalSqlExecutor) =>
      createApprovals({
        store: postgresApprovalsStore(sessionExecutor, { schema }),
        definitions,
        authorize: () => true,
      }).forTenant("team");
    let waiter: ReturnType<typeof track> | undefined;
    await holderSession.transaction(async (tx) => {
      const held = await onSession(holderSession).inTransaction(tx).decide(decision);
      expect(held.status).toBe("applied");
      waiter = track(onSession(waiterSession).decide(declined));
      await waitUntilBlocked(executor, waiterName, () => waiter?.settled() ?? false);
    });
    const lost = await waiter?.promise;
    // The loser read the approval only after the winner committed: it returns the decided state.
    expect(lost).toMatchObject({
      status: "stale",
      approval: { revision: 2, decision: "approved", decidedBy: "reviewer" },
    });
    expect((await approvals.decide(decision)).status).toBe("duplicate");

    const history = await approvals.history({
      ...ref,
      actorId: "viewer",
      id: first.approval.id,
      limit: 2,
    });
    expect(history?.items.map((event) => event.action)).toEqual(["request", "assign"]);
    const rest = await approvals.history({
      ...ref,
      actorId: "viewer",
      id: first.approval.id,
      cursor: history?.nextCursor ?? null,
    });
    expect(rest?.items[0]?.action).toBe("decide");
    expect(rest?.items[0]?.createdAt).toMatch(/Z$/);
    expect(
      await service.forTenant("other").get({ ...ref, actorId: "viewer", id: first.approval.id }),
    ).toBeNull();

    allowRequesterRead = false;
    expect(await approvals.get({ ...ref, id: first.approval.id, actorId: "requester" })).toBeNull();
    expect(
      isApprovalsError(
        await rejection(approvals.request({ ...ref, key: "request", actorId: "requester" })),
        "NOT_FOUND",
      ),
    ).toBe(true);

    const long = { ...ref, subjectId: "order-2", actorId: "manager" } as const;
    const audit = (await approvals.request({ ...long, key: "request" })).approval;
    for (let revision = 0; revision < 12; revision++) {
      await approvals.assign({
        ...long,
        approvalId: audit.id,
        expectedRevision: revision,
        key: `assign-${revision}`,
        assigneeId: `reviewer-${revision}`,
      });
    }
    const revisions: number[] = [];
    let cursor: string | null = null;
    do {
      const page: HistoryPage | null = await approvals.history({
        ...long,
        id: audit.id,
        limit: 3,
        cursor,
      });
      revisions.push(...(page?.items.map((item) => item.revision) ?? []));
      cursor = page?.nextCursor ?? null;
    } while (cursor !== null);
    expect(revisions).toEqual(Array.from({ length: 13 }, (_, revision) => revision));

    // History pages stop at the revision that was authorized, even if a write commits meanwhile.
    const snapshot = { ...ref, subjectId: "snapshot" } as const;
    const initial = (await approvals.request({ ...snapshot, key: "request", actorId: "requester" }))
      .approval;
    const concurrentHistory = approvals.history({
      ...snapshot,
      id: initial.id,
      actorId: "temporary-reader",
    });
    await reading.promise;
    try {
      await approvals.assign({
        ...snapshot,
        approvalId: initial.id,
        actorId: "manager",
        key: "assign",
        expectedRevision: 0,
        assigneeId: "reviewer",
      });
    } finally {
      assigned.resolve();
    }
    expect((await concurrentHistory)?.items.map((event) => event.revision)).toEqual([0]);

    const access = { type: "access", subjectId: "dataset-1", subjectVersion: "v1" } as const;
    const grant = await approvals.request({ ...access, key: "request", actorId: "analyst" });
    const review = {
      type: "access",
      subjectId: "dataset-1",
      approvalId: grant.approval.id,
      actorId: "owner",
      key: "review",
      expectedRevision: 0,
    } as const;
    const wrong = "approved" as "accepted";
    expect(
      isApprovalsError(
        await rejection(approvals.decide({ ...review, decision: wrong })),
        "INVALID_INPUT",
      ),
    ).toBe(true);
    expect(
      (await approvals.decide({ ...review, decision: "needs_context" })).approval.decision,
    ).toBe("needs_context");
  });

  test("request conflicts are preserved with PostgreSQL booleans returned as text", async () => {
    const schema = janitor.name("text_parser");
    await migrate({ executor, migrations, schema });
    const textPool = new pg.Pool({
      connectionString: databaseUrl,
      types: {
        getTypeParser(oid, format) {
          return oid === 16 ? String : pg.types.getTypeParser(oid, format);
        },
      },
    });
    sessions.push(textPool);
    const client = createApprovals({
      store: postgresApprovalsStore(fromPg(textPool), { schema }),
      definitions,
      authorize: () => true,
    }).forTenant("team");
    const input = {
      type: "refund",
      subjectId: "order",
      subjectVersion: "v1",
      actorId: "owner",
      key: "request",
    } as const;
    await client.request(input);
    expect((await client.request(input)).status).toBe("duplicate");
    await expect(client.request({ ...input, subjectVersion: "v2" })).rejects.toMatchObject({
      code: "KEY_CONFLICT",
    });
  });

  test("query-only wrappers must join a transaction and roll back with it", async () => {
    const schema = janitor.name("query_only");
    await migrate({ executor, migrations, schema });
    const client = createApprovals({
      store: postgresApprovalsStore(executor, { schema }),
      definitions,
      authorize: () => true,
    }).forTenant("team");
    const input = {
      type: "refund",
      subjectId: "order",
      subjectVersion: "v1",
      actorId: "owner",
      key: "request",
    } as const;
    const root = { query: executor.query.bind(executor) };
    await expect(client.inTransaction(root).request(input)).rejects.toMatchObject({
      code: "TRANSACTION_REQUIRED",
    });
    await expect(
      executor.transaction(async (tx) => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", []);
        const joined = client.inTransaction({ query: tx.query.bind(tx) });
        expect((await joined.request(input)).status).toBe("created");
        throw new Error("host rollback");
      }),
    ).rejects.toThrow("host rollback");
    const { status, approval } = await client.request(input);
    expect(status).toBe("created");
    await expect(
      client.inTransaction(root).assign({
        ...input,
        approvalId: approval.id,
        expectedRevision: 0,
        key: "assign",
        assigneeId: "one",
      }),
    ).rejects.toMatchObject({ code: "TRANSACTION_REQUIRED" });
  });

  test("catching a clock error cannot commit a decision without its event", async () => {
    const schema = janitor.name("clock");
    await migrate({ executor, migrations, schema });
    const store = postgresApprovalsStore(executor, { schema });
    const options = { store, definitions, authorize: () => true };
    const client = createApprovals(options).forTenant("team");
    const broken = createApprovals({ ...options, clock: { now: () => new Date(NaN) } }).forTenant(
      "team",
    );
    const ref = { type: "refund", subjectId: "order", actorId: "requester" } as const;
    const request = { ...ref, key: "request", subjectVersion: "v1" };
    const { approval } = await client.request(request);
    const decide = {
      ...ref,
      approvalId: approval.id,
      key: "decision",
      actorId: "reviewer",
      expectedRevision: 0,
      decision: "approved",
    } as const;
    const error = await executor.transaction((tx) =>
      rejection(broken.inTransaction(tx).decide(decide)),
    );
    const read = { ...ref, id: approval.id };
    expect(await client.get(read)).toMatchObject({ revision: 0, decision: null });
    expect(error).toMatchObject({ code: "INVALID_INPUT", details: { path: "clock" } });
    expect((await client.decide(decide)).status).toBe("applied");
    expect((await client.history(read))?.items.map((item) => item.key)).toEqual([
      "request",
      "decision",
    ]);
    expect(() => client.inTransaction(executor)).toThrowError(
      expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
    );
  });

  test.each([
    ["same", "duplicate"],
    ["distinct", "stale"],
    ["conflict", "conflict"],
  ] as const)("overlapping assignments on one session resolve %s keys", async (mode, expected) => {
    const schema = janitor.name("joined");
    await migrate({ executor, migrations, schema });
    const store = postgresApprovalsStore(executor, { schema });
    const bothRead = Promise.withResolvers<void>();
    let readers = 0;
    const client = createApprovals({
      store,
      definitions,
      async authorize({ operation, approval }) {
        if (operation === "assign" && approval?.revision === 0) {
          if (++readers === 2) bothRead.resolve();
          await bothRead.promise;
        }
        return true;
      },
    }).forTenant("team");
    const ref = { type: "refund", subjectId: "order", actorId: "manager" } as const;
    const {
      approval: { id },
    } = await client.request({ ...ref, key: "req", subjectVersion: "v1" });
    const a = { ...ref, approvalId: id, expectedRevision: 0, key: "assign", assigneeId: "one" };
    const b = {
      ...a,
      key: mode === "distinct" ? "other" : a.key,
      assigneeId: mode === "same" ? "one" : "two",
    };
    const results = await executor.transaction((tx) =>
      Promise.allSettled([client.inTransaction(tx).assign(a), client.inTransaction(tx).assign(b)]),
    );
    const current = await client.get({ ...ref, id });
    expect(current?.revision).toBe(1);
    const outcomes = results.map((result) => {
      if (result.status === "rejected") {
        expect(isApprovalsError(result.reason, "KEY_CONFLICT")).toBe(true);
        return "conflict";
      }
      expect(result.value.approval).toEqual(current);
      return result.value.status;
    });
    expect(outcomes.sort()).toEqual(["applied", expected]);
    expect((await client.history({ ...ref, id }))?.items).toHaveLength(2);
  });

  test("a lost assignment recognizes a replay committed before the revision reread", async () => {
    const schema = janitor.name("joined_replay");
    await migrate({ executor, migrations, schema });
    const store = postgresApprovalsStore(executor, { schema });
    const options = { store, definitions, authorize: () => true };
    const client = createApprovals(options).forTenant("team");
    const ref = { type: "refund", subjectId: "order", actorId: "manager" } as const;
    const { approval } = await client.request({ ...ref, key: "req", subjectVersion: "v1" });
    const command = {
      ...ref,
      approvalId: approval.id,
      key: "a",
      assigneeId: "one",
      expectedRevision: 0,
    };

    // Interleave two other assignments on the same transaction, immediately before
    // the original write and its subsequent reread. All three use the real store.
    const interleaved: ApprovalsStore = {
      ...store,
      inTransaction(tx) {
        const bound = store.inTransaction(tx);
        const sibling = client.inTransaction(tx);
        let lost = false;
        return {
          ...bound,
          async update(row, event) {
            await sibling.assign({ ...command, key: "b", assigneeId: "two" });
            const result = await bound.update(row, event);
            lost = result === null;
            return result;
          },
          async get(scope, id, lock) {
            if (lost) {
              lost = false;
              await sibling.assign({ ...command, expectedRevision: 1 });
            }
            return bound.get(scope, id, lock);
          },
        };
      },
    };
    const original = createApprovals({ ...options, store: interleaved }).forTenant("team");
    const result = await executor.transaction((tx) => original.inTransaction(tx).assign(command));
    expect(result).toMatchObject({
      status: "duplicate",
      approval: { revision: 2, assigneeId: "one" },
    });
    expect(
      (await client.history({ ...ref, id: approval.id }))?.items.map((item) => item.key),
    ).toEqual(["req", "b", "a"]);
  });

  test("a removed decision cannot masquerade as a value of a narrowed definition", async () => {
    const schema = janitor.name("definition");
    await migrate({ executor, migrations, schema });
    const store = postgresApprovalsStore(executor, { schema });
    const client = createApprovals({ store, definitions, authorize: () => true }).forTenant("team");
    const request = {
      type: "refund",
      subjectId: "order",
      subjectVersion: "v1",
      key: "req",
      actorId: "requester",
    } as const;
    const {
      approval: { id },
    } = await client.request(request);
    await client.decide({
      ...request,
      approvalId: id,
      key: "d",
      actorId: "reviewer",
      decision: "declined",
      expectedRevision: 0,
    });
    const narrowed = createApprovals({
      store,
      definitions: { refund: { decisions: ["approved"] } },
      authorize: () => true,
    }).forTenant("team");
    const incompatible = { code: "INCOMPATIBLE_DEFINITION" };
    await expect(narrowed.get({ ...request, id })).rejects.toMatchObject(incompatible);
    await expect(narrowed.request(request)).rejects.toMatchObject(incompatible);
    await expect(
      narrowed.decide({
        ...request,
        approvalId: id,
        key: "new",
        actorId: "reviewer",
        decision: "approved",
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject(incompatible);
  });

  test("the documented preview upgrade yields a fresh install's schema and keeps the data", async () => {
    const legacy = janitor.name("approvals_preview");
    const upgraded = janitor.name("Approvals_Upgraded");
    const fresh = janitor.name("approvals_fresh");
    const previewSchema = readFileSync(
      new URL("../fixtures/preview-schema.sql", import.meta.url),
      "utf8",
    );
    await executor.transaction(async (tx) => {
      await tx.query(
        `CREATE SCHEMA "${legacy}"; SET LOCAL search_path TO "${legacy}";\n${previewSchema}
        INSERT INTO makerkit_approval_request
          (tenant_id,type,subject_id,id,subject_version,request_key,requested_by,revision)
          VALUES ('t','refund','order','a1','v1','request','requester',0);
        INSERT INTO makerkit_approval_event
          (tenant_id,type,subject_id,approval_id,key,action,actor_id,revision,created_at)
          VALUES ('t','refund','order','a1','request','request','requester',0,'2026-02-03T04:05:06.789Z');`,
        [],
      );
    });

    const upgrade = upgradeSql
      .replaceAll("public.", `"${legacy}".`)
      // The schema as a string value, then as an identifier.
      .replaceAll("'approvals'", `'${upgraded}'`)
      .replaceAll(/\bapprovals\b/g, `"${upgraded}"`);
    await executor.transaction((tx) => tx.query(upgrade, []));
    await executor.transaction((tx) => tx.query(upgrade, []));

    const baselined = await migrate({ executor, migrations, schema: upgraded, baseline: 1 });
    expect(baselined.baselined.map((entry) => entry.version)).toEqual([1]);
    await migrate({ executor, migrations, schema: fresh });
    const expected = await describeSchema(executor, fresh);
    expect(expected.length).toBeGreaterThan(20);
    expect(await describeSchema(executor, upgraded)).toEqual(expected);

    const approvals = createApprovals({
      store: postgresApprovalsStore(executor, { schema: upgraded }),
      definitions,
      authorize: () => true,
    }).forTenant("t");
    const ref = { type: "refund", subjectId: "order" } as const;
    const existing = await approvals.get({ ...ref, id: "a1", actorId: "viewer" });
    expect(existing?.createdAt).toBe("2026-02-03T04:05:06.789Z");
    const decided = await approvals.decide({
      ...ref,
      approvalId: "a1",
      actorId: "reviewer",
      key: "decide",
      expectedRevision: 0,
      decision: "approved",
    });
    expect(decided.status).toBe("applied");
  });
});
