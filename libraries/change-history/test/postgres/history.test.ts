import { migrate } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createChangeHistory, isChangeHistoryError } from "../../src/index.ts";
import type { ChangeHistoryService, KindDefinitions } from "../../src/index.ts";
import { migrations, postgresChangeHistoryStore } from "../../src/postgres.ts";
import { databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";

const kinds = {
  evidence: { fields: ["status", "excerpt"], text: ["excerpt"] },
} as const satisfies KindDefinitions;
const actor = { type: "user", id: "alice" };

/** A promise with its resolver, for handing control between sessions. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Resolves once the session named `applicationName` waits on a lock. */
async function waitUntilBlocked(observer: SqlExecutor, applicationName: string): Promise<void> {
  // Deterministic barrier: poll PostgreSQL until the session reports a lock wait. A test
  // timeout only flags a stall; it proves nothing.
  for (;;) {
    const { rows } = await observer.query(
      `SELECT 1 FROM pg_catalog.pg_stat_activity
       WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [applicationName],
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describeWithDatabase("Change History on PostgreSQL", () => {
  const janitor = new SchemaJanitor();
  const pools: pg.Pool[] = [];
  let observer: TransactionalSqlExecutor;
  let schema: string;
  let tenant = 0;

  /** A service on its own connection, named so a lock wait can be observed. */
  function session(name: string): {
    executor: TransactionalSqlExecutor;
    history: ChangeHistoryService<typeof kinds>;
  } {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, application_name: name });
    pools.push(pool);
    const executor = fromPg(pool);
    const history = createChangeHistory({
      store: postgresChangeHistoryStore(executor, { schema }),
      kinds,
      requestSecret: "integration-secret-for-change-history",
      authorize: () => true,
    });
    return { executor, history };
  }

  beforeAll(async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    pools.push(pool);
    observer = fromPg(pool);
    schema = janitor.name("change_history");
    await migrate({ executor: observer, migrations, schema });
  });
  afterAll(async () => {
    await janitor.drop(observer);
    await Promise.all(pools.map((pool) => pool.end()));
  });

  const nextTenant = () => `tenant_${(tenant += 1)}`;
  const add = (id: string, key = `add-${id}`) => ({
    actor,
    operation: "evidence_add",
    key,
    request: { id },
    target: { kind: "evidence" as const, id, expectedVersion: 0 },
    changes: { status: "proposed" },
  });

  test("the feed holds back a later commit until an earlier transaction ends", async () => {
    const tenantId = nextTenant();
    const a = session("feed_a");
    const b = session("feed_b");
    const reader = session("feed_reader").history.forTenant(tenantId);
    const aWrote = gate();
    const aMayCommit = gate();

    // A takes the lower transaction id, then stays open while B commits.
    const aDone = a.executor.transaction(async (tx) => {
      await a.history.forTenant(tenantId).inTransaction(tx).record(add("from_a"));
      aWrote.open();
      await aMayCommit.opened;
    });
    await aWrote.opened;
    await b.history.forTenant(tenantId).record(add("from_b"));

    const early = await reader.changesSince({ actor });
    expect(early?.items).toEqual([]);
    expect((await reader.feedStatus({ actor }))?.heldSince).not.toBeNull();

    aMayCommit.open();
    await aDone;
    const late = await reader.changesSince({ actor, cursor: early!.nextCursor });
    expect(late?.items.map((item) => item.id)).toEqual(["from_a", "from_b"]);
    const after = await reader.changesSince({ actor, cursor: late!.nextCursor });
    expect(after?.items).toEqual([]);
    expect((await reader.feedStatus({ actor }))?.heldSince).toBeNull();
  });

  test("a snapshot taken while another write is open later reports that write, not its own", async () => {
    const tenantId = nextTenant();
    const a = session("snap_a");
    const b = session("snap_b");
    const reader = session("snap_reader").history.forTenant(tenantId);
    await reader.record(add("before"));
    const aWrote = gate();
    const aMayCommit = gate();

    const aDone = a.executor.transaction(async (tx) => {
      await a.history.forTenant(tenantId).inTransaction(tx).record(add("concurrent"));
      aWrote.open();
      await aMayCommit.opened;
    });
    await aWrote.opened;

    const snapshotId = await b.executor.transaction(async (tx) => {
      const inTx = b.history.forTenant(tenantId).inTransaction(tx);
      const draft = await inTx.beginSnapshot();
      // The decision's own write in the same transaction must not count as unseen.
      await inTx.record(add("decision_write"));
      const saved = await draft.save({
        actor,
        label: "SNAP-1",
        pin: [{ kind: "evidence", id: "before", version: 1 }],
      });
      if (saved.status !== "saved") throw new Error("snapshot not saved");
      return saved.snapshot.id;
    });
    aMayCommit.open();
    await aDone;
    await reader.record(add("after"));

    const since = await reader.changesSince({ actor, snapshot: snapshotId });
    expect(since?.items.map((item) => item.id)).toEqual(["concurrent", "after"]);
  });

  test("a concurrent retry with the same key waits, then replays", async () => {
    const tenantId = nextTenant();
    const first = session("key_first");
    const second = session("key_second");
    const firstWrote = gate();
    const firstMayCommit = gate();

    const firstDone = first.executor.transaction(async (tx) => {
      const result = await first.history
        .forTenant(tenantId)
        .inTransaction(tx)
        .record(add("e1", "shared"), async () => ({ evidence: "e1" }));
      firstWrote.open();
      await firstMayCommit.opened;
      return result;
    });
    await firstWrote.opened;
    let applied = 0;
    const retry = second.history.forTenant(tenantId).record(add("e1", "shared"), async () => {
      applied += 1;
      return { evidence: "other" };
    });
    await waitUntilBlocked(observer, "key_second");
    firstMayCommit.open();
    expect((await firstDone).status).toBe("recorded");
    expect(await retry).toEqual({ status: "replayed", result: { evidence: "e1" } });
    expect(applied).toBe(0);
  });

  test("a retry waiting on a key that rolls back runs as the first write", async () => {
    const tenantId = nextTenant();
    const first = session("rollback_first");
    const second = session("rollback_second");
    const firstWrote = gate();
    const firstMayEnd = gate();

    const firstDone = first.executor
      .transaction(async (tx) => {
        await first.history.forTenant(tenantId).inTransaction(tx).record(add("e1", "shared"));
        firstWrote.open();
        await firstMayEnd.opened;
        throw new Error("host aborts");
      })
      .catch(() => "aborted");
    await firstWrote.opened;
    const retry = second.history.forTenant(tenantId).record(add("e1", "shared"));
    await waitUntilBlocked(observer, "rollback_second");
    firstMayEnd.open();
    expect(await firstDone).toBe("aborted");
    expect(await retry).toMatchObject({ status: "recorded", change: { version: 1 } });
  });

  test("racing confirmations run the effect once", async () => {
    const tenantId = nextTenant();
    const first = session("confirm_first");
    const second = session("confirm_second");
    const setup = first.history.forTenant(tenantId);
    await setup.record(add("e1"));
    const prepared = await setup.prepare({
      actor,
      action: "dismiss",
      key: "p",
      request: {},
      targets: [{ kind: "evidence", id: "e1", expectedVersion: 1 }],
      summary: "Dismiss e1",
    });
    if (prepared.status !== "prepared") throw new Error("not prepared");
    const id = prepared.prepared.id;

    let runs = 0;
    const firstInEffect = gate();
    const firstMayFinish = gate();
    const firstDone = first.history
      .forTenant(tenantId)
      .confirm({ actor, id }, async ({ history }) => {
        runs += 1;
        await history.record({
          actor,
          operation: "evidence_review",
          key: `confirm-${id}`,
          request: {},
          target: { kind: "evidence", id: "e1", expectedVersion: 1 },
          changes: { status: "dismissed" },
        });
        firstInEffect.open();
        await firstMayFinish.opened;
        return { evidence: "e1" };
      });
    await firstInEffect.opened;
    const secondDone = second.history.forTenant(tenantId).confirm({ actor, id }, async () => {
      runs += 1;
      return {};
    });
    await waitUntilBlocked(observer, "confirm_second");
    firstMayFinish.open();
    expect(await firstDone).toEqual({ status: "confirmed", result: { evidence: "e1" } });
    expect(await secondDone).toEqual({ status: "already_confirmed", result: { evidence: "e1" } });
    expect(runs).toBe(1);
  });

  test("an erasing confirmation and another action on the same record do not deadlock", async () => {
    const tenantId = nextTenant();
    const eraser = session("lock_eraser");
    const other = session("lock_other");
    const setup = eraser.history.forTenant(tenantId);
    await setup.record(add("e1"));
    const prepare = async (key: string) => {
      const prepared = await setup.prepare({
        actor,
        action: key,
        key,
        request: {},
        targets: [{ kind: "evidence", id: "e1", expectedVersion: 1 }],
        summary: `Action ${key}`,
      });
      if (prepared.status !== "prepared") throw new Error("not prepared");
      return prepared.prepared.id;
    };
    const eraseId = await prepare("erase");
    const dismissId = await prepare("dismiss");

    const inEffect = gate();
    const mayErase = gate();
    const erased = setup.confirm({ actor, id: eraseId }, async ({ history }) => {
      inEffect.open();
      await mayErase.opened;
      // Erasure clears the summary of every action pinning e1, including the waiting one.
      await history.erase({ actor, target: { kind: "evidence", id: "e1" } });
      return {};
    });
    await inEffect.opened;
    const dismissed = other.history
      .forTenant(tenantId)
      .confirm({ actor, id: dismissId }, async () => ({}));
    await waitUntilBlocked(observer, "lock_other");
    mayErase.open();
    expect((await erased).status).toBe("confirmed");
    expect(await dismissed).toMatchObject({ status: "stale", head: { state: "erased" } });
    const refused = await setup.getPrepared({ actor, id: dismissId });
    expect(refused).toMatchObject({ status: "refused", refusal: "stale", summary: null });
  });

  test("the callback may write through the host's outer transaction executor", async () => {
    const tenantId = nextTenant();
    const { executor, history } = session("outer_tx");
    const table = `"${schema}".host_row`;
    await executor.query(`CREATE TABLE ${table} (id text PRIMARY KEY)`, []);
    await executor.transaction(async (tx) => {
      const result = await history
        .forTenant(tenantId)
        .inTransaction(tx)
        .record(add("e1"), async () => {
          await tx.query(`INSERT INTO ${table} VALUES ('e1')`, []);
          return { evidence: "e1" };
        });
      expect(result.status).toBe("recorded");
      const stale = await history
        .forTenant(tenantId)
        .inTransaction(tx)
        .record(add("e1", "second"), async () => {
          await tx.query(`INSERT INTO ${table} VALUES ('never')`, []);
          return {};
        });
      expect(stale.status).toBe("stale");
    });
    expect((await executor.query(`SELECT id FROM ${table}`, [])).rows).toEqual([{ id: "e1" }]);
  });

  test("a confirmation holds the pinned heads until commit", async () => {
    const tenantId = nextTenant();
    const confirmer = session("pin_confirmer");
    const writer = session("pin_writer");
    const setup = confirmer.history.forTenant(tenantId);
    await setup.record(add("e1"));
    const prepared = await setup.prepare({
      actor,
      action: "dismiss",
      key: "p",
      request: {},
      targets: [{ kind: "evidence", id: "e1", expectedVersion: 1 }],
      summary: "Dismiss e1",
    });
    if (prepared.status !== "prepared") throw new Error("not prepared");
    const inEffect = gate();
    const mayFinish = gate();
    const confirmed = setup.confirm({ actor, id: prepared.prepared.id }, async () => {
      inEffect.open();
      await mayFinish.opened;
      return {};
    });
    await inEffect.opened;
    const write = writer.history.forTenant(tenantId).record({
      actor,
      operation: "evidence_edit",
      key: "edit",
      request: {},
      target: { kind: "evidence", id: "e1", expectedVersion: 1 },
      changes: { status: "edited" },
    });
    await waitUntilBlocked(observer, "pin_writer");
    mayFinish.open();
    expect((await confirmed).status).toBe("confirmed");
    expect(await write).toMatchObject({ status: "recorded", change: { version: 2 } });
  });

  test("writes refuse to run outside READ COMMITTED", async () => {
    const tenantId = nextTenant();
    const { executor, history } = session("isolation");
    const outcome = await executor
      .transaction(async (tx) => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
        return history.forTenant(tenantId).inTransaction(tx).record(add("e1"));
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isChangeHistoryError(outcome, "UNSUPPORTED_ISOLATION")).toBe(true);
  });
});
