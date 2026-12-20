import { createChangeHistory, isChangeHistoryError } from "@makerkit/change-history";
import { postgresChangeHistoryStore } from "@makerkit/change-history/postgres";
import { fromDrizzle } from "@makerkit/stack-kit/sql/drizzle";
import type { DrizzleDatabase } from "@makerkit/stack-kit/sql/drizzle";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePostgresJs } from "drizzle-orm/postgres-js";
import pg from "pg";
import postgres from "postgres";

interface Environment {
  HYPERDRIVE: { connectionString: string };
  CHANGE_HISTORY_SMOKE_SCHEMA: string;
}

const kinds = { evidence: { fields: ["status", "excerpt"], text: ["excerpt"] } } as const;
const actor = { type: "user", id: "smoke" };

// This assertion belongs to the smoke harness, not a public library boundary.
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Opens a Drizzle database over the Hyperdrive binding with the requested driver. */
async function open(
  driver: string,
  connectionString: string,
): Promise<{ db: DrizzleDatabase; close: () => Promise<void> }> {
  if (driver === "pg") {
    const client = new pg.Client({ connectionString });
    await client.connect();
    return { db: drizzlePg({ client }) as unknown as DrizzleDatabase, close: () => client.end() };
  }
  const client = postgres(connectionString, { max: 5, fetch_types: false });
  return {
    db: drizzlePostgresJs({ client }) as unknown as DrizzleDatabase,
    close: () => client.end(),
  };
}

async function smoke(env: Environment, driver: string) {
  const schema = env.CHANGE_HISTORY_SMOKE_SCHEMA;
  const tenantId = `tenant_${crypto.randomUUID().replaceAll("-", "")}`;
  const { db, close } = await open(driver, env.HYPERDRIVE.connectionString);
  try {
    const executor = fromDrizzle(db);
    const history = createChangeHistory({
      store: postgresChangeHistoryStore(executor, { schema }),
      kinds,
      requestSecret: "workers-smoke-secret-for-change-history",
      authorize: () => true,
    });
    const tenant = history.forTenant(tenantId);
    const hostRow = `"${schema}".host_row`;
    const create = (id: string, key: string) => ({
      actor,
      operation: "evidence_add",
      key,
      request: { id },
      target: { kind: "evidence" as const, id, expectedVersion: 0 },
      changes: { status: "proposed", excerpt: `Quote ${id}` },
    });

    // 1. Joined: the library writes in the application's Drizzle transaction.
    const recorded = await db.transaction(async (tx) =>
      tenant.inTransaction(fromDrizzle(tx)).record(create("e1", "k1"), async (savepoint) => {
        await savepoint.query(`INSERT INTO ${hostRow} (tenant_id, id) VALUES ($1, $2)`, [
          tenantId,
          "e1",
        ]);
        return { evidence: "e1" };
      }),
    );
    assert(recorded.status === "recorded", "record did not record");

    // 2. A retry replays.
    const replayed = await tenant.record(create("e1", "k1"));
    assert(replayed.status === "replayed", "retry did not replay");

    // 3. A failing host write rolls back to the savepoint, and the outer transaction commits.
    await db.transaction(async (tx) => {
      const failed = await tenant
        .inTransaction(fromDrizzle(tx))
        .record(create("e2", "k2"), async (savepoint) => {
          await savepoint.query(`INSERT INTO ${hostRow} (tenant_id, id) VALUES ($1, $2)`, [
            tenantId,
            "e2",
          ]);
          throw new Error("host failure");
        })
        .then(
          () => "committed",
          (error: unknown) => (error instanceof Error ? error.message : "other"),
        );
      assert(failed === "host failure", "host failure did not propagate");
    });
    const rolledBack =
      (await tenant.head({ actor, target: { kind: "evidence", id: "e2" } })) === null;

    // 4. A stale version is refused.
    const stale = await tenant.record({
      ...create("e1", "k3"),
      target: { kind: "evidence", id: "e1", expectedVersion: 5 },
    });

    // The same key with another request conflicts (erasure below frees e1's keys).
    const conflict = await tenant.record({ ...create("e9", "k1") }).then(
      () => false,
      (error: unknown) => isChangeHistoryError(error, "IDEMPOTENCY_CONFLICT"),
    );

    // 5. A prepared erasure confirms once, through the root executor's transactions.
    const prepared = await tenant.prepare({
      actor,
      action: "erase",
      key: "p1",
      request: {},
      targets: [{ kind: "evidence", id: "e1", expectedVersion: 1 }],
      summary: "Erase e1",
    });
    assert(prepared.status === "prepared", "prepare failed");
    const confirmed = await tenant.confirm({ actor, id: prepared.prepared.id }, async (scope) => {
      const erased = await scope.history.erase({ actor, target: { kind: "evidence", id: "e1" } });
      assert(erased.status === "erased", "erase failed");
      return { erased: "e1" };
    });
    const again = await tenant.confirm({ actor, id: prepared.prepared.id }, async () => ({}));

    // 6. The feed returns both committed changes once.
    const feed = await tenant.changesSince({ actor });

    return {
      tenantId,
      driver,
      recorded: true,
      replayed: true,
      rolledBack,
      stale: stale.status === "stale",
      confirmed: confirmed.status === "confirmed",
      alreadyConfirmed: again.status === "already_confirmed",
      feed: feed?.items.map((item) => `${item.id}:${item.operation}`) ?? [],
      conflict,
    };
  } finally {
    await close();
  }
}

export default {
  async fetch(request: Request, env: Environment): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/imports") return Response.json({ imported: true });
    try {
      return Response.json(await smoke(env, url.searchParams.get("driver") ?? "postgres"));
    } catch (error) {
      // Never return SQL, values or connection strings.
      const code = isChangeHistoryError(error) ? error.code : "WORKERS_SMOKE_FAILED";
      const message =
        error instanceof Error && !isChangeHistoryError(error) ? error.message.slice(0, 80) : "";
      return Response.json({ code, message }, { status: 500 });
    }
  },
};
