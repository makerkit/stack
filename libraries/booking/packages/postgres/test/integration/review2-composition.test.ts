import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingAdapter, BookingCommand } from "@makerkit/booking/adapter";
import { postgresAdapter as bundledAdapter } from "@makerkit/booking-postgres";
import { Pool } from "pg";
import postgres from "postgres";
import { describe, expect, inject, it } from "vite-plus/test";
import { postgresAdapter } from "../../src/postgres-adapter.ts";
import { migrate } from "../helpers/session.ts";
import { sqlSession, type SqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";

const schema = "review2_composition";
const at = "2026-02-10T09:00:00.000Z";
function resource(id: string): BookingCommand {
  return {
    type: "resource.upsert",
    tenantId: "a",
    resource: {
      id,
      tenantId: "a",
      kind: "person",
      name: id,
      defaultScheduleId: null,
      metadata: {},
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
    },
  };
}

async function fixture(
  driver: string,
  run: (adapter: BookingAdapter<SqlExecutor>, pool: Pool) => Promise<void>,
) {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (client) => {
    await migrate({ client, schema });
    await client.query(`CREATE TABLE ${schema}.app_rows (id integer PRIMARY KEY)`);
    const pool = new Pool({ connectionString: url, max: 1 });
    const database = postgres(url, { prepare: false, max: 1 });
    const adapter =
      driver === "pg"
        ? postgresAdapter(fromPg(pool), { schema })
        : postgresAdapter(fromPostgresJs(database), { schema });
    try {
      await run(adapter, pool);
    } finally {
      await pool.end();
      await database.end();
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });
}

// ADR-0016/0020, DEC011(2)/(4); real PostgreSQL regression evidence.
describe.each(["pg", "postgres.js"])("review 2 composition on %s", (driver) => {
  it("keeps the same session identity through nested composition savepoints", async () => {
    await fixture(driver, async (adapter) => {
      await adapter.transaction!(async (tx) => {
        expect(tx[sqlSession]).toBeDefined();
        await tx.savepoint!(async (inner) => {
          expect(inner[sqlSession]).toBe(tx[sqlSession]);
        });
      });
    });
  });

  it.each(["local wrapper", "separate bundle", "separate bundle wrapper"])(
    "retries a serialization failure through a %s without replaying a committed write",
    async (join) => {
      await fixture(driver, async (adapter, pool) => {
        const writer =
          join === "local wrapper" ? adapter : bundledAdapter(fromPg(pool), { schema });

        // The sequence advances across rollback, so only the first INSERT aborts.
        await pool.query(`
          CREATE SEQUENCE ${schema}.attempts;
          CREATE FUNCTION ${schema}.abort_once() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF nextval('${schema}.attempts') = 1 THEN
              RAISE serialization_failure;
            END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER abort_once BEFORE INSERT ON ${schema}.resources
            FOR EACH ROW EXECUTE FUNCTION ${schema}.abort_once();
        `);

        let attempts = 0;
        let previous: SqlExecutor | undefined;
        await adapter.transaction!(async (tx) => {
          attempts++;
          if (previous) {
            await expect(
              writer.read.resources.get(
                { tenantId: "a", id: "retried" },
                { transaction: previous },
              ),
            ).rejects.toMatchObject({
              code: "VALIDATION_FAILED",
              details: { reason: "invalid_transaction" },
            });
          }
          previous = tx;

          await tx.query(`INSERT INTO ${schema}.app_rows VALUES ($1)`, [attempts]);
          const transaction = join === "separate bundle" ? tx : { ...tx };
          await writer.execute(resource("retried"), { transaction });
        });
        expect((await pool.query(`SELECT id FROM ${schema}.app_rows`)).rows).toEqual([{ id: 2 }]);
        expect(await adapter.read.resources.get({ tenantId: "a", id: "retried" })).toMatchObject({
          version: 1,
        });
      });
    },
  );

  it("serializes savepoints on separate wrappers over a shared session", async () => {
    await fixture(driver, async (adapter) => {
      await adapter.transaction!(async (tx) => {
        const results = await Promise.allSettled(
          ["one", "two"].map((id) => adapter.execute(resource(id), { transaction: { ...tx } })),
        );
        expect(results).toMatchObject([
          { status: "fulfilled", value: { ok: true } },
          { status: "fulfilled", value: { ok: true } },
        ]);
      });
      const page = await adapter.read.resources.list({ tenantId: "a", limit: 10 });
      expect(page.items.map((item) => item.id)).toEqual(["one", "two"]);
    });
  });

  it.each(["read", "duplicate"])(
    "rejects caught failing %s and persists nothing",
    async (failure) => {
      await fixture(driver, async (adapter, pool) => {
        await expect(
          adapter.transaction!(async (transaction) => {
            await adapter.execute(resource("rolled-back"), { transaction });
            await transaction.query(`INSERT INTO ${schema}.app_rows VALUES (1)`, []);
            if (failure === "read") {
              await transaction.query(
                `ALTER TABLE ${schema}.resources RENAME TO hidden_resources`,
                [],
              );
              await expect(
                adapter.read.resources.get({ tenantId: "a", id: "rolled-back" }, { transaction }),
              ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
            } else {
              await transaction
                .query(`INSERT INTO ${schema}.app_rows VALUES (1)`, [])
                .catch(() => {});
            }
            return "must not succeed";
          }),
        ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
        expect(await adapter.read.resources.get({ tenantId: "a", id: "rolled-back" })).toBeNull();
        expect((await pool.query(`SELECT * FROM ${schema}.app_rows`)).rows).toEqual([]);
      });
    },
  );

  it("rolls back writes and preserves application callback exceptions", async () => {
    await fixture(driver, async (adapter) => {
      const failure = new Error("Application callback failure");
      await expect(
        adapter.transaction!(async (transaction) => {
          await adapter.execute(resource("rolled-back"), { transaction });
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(await adapter.read.resources.get({ tenantId: "a", id: "rolled-back" })).toBeNull();
    });
  });

  it("rejects saved handles while a max-one pool serves another borrower", async () => {
    await fixture(driver, async (adapter) => {
      let saved: SqlExecutor | undefined;
      await adapter.transaction!(async (transaction) => {
        saved = transaction;
      });
      await adapter.transaction!(async (transaction) => {
        await transaction.query(`INSERT INTO ${schema}.app_rows VALUES (1)`, []);
        await expect(
          saved!.query(`INSERT INTO ${schema}.app_rows VALUES (2)`, []),
        ).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
          details: { reason: "invalid_transaction" },
        });
        expect((await transaction.query(`SELECT id FROM ${schema}.app_rows`, [])).rows).toEqual([
          { id: 1 },
        ]);
      });
    });
  });

  it("rejects an un-awaited joined command after the callback returns", async () => {
    await fixture(driver, async (adapter) => {
      let late: Promise<unknown> | undefined;
      await adapter.transaction!(async (transaction) => {
        late = adapter.execute(resource("late"), { transaction });
        void late.catch(() => {});
      });
      await expect(late).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_transaction" },
      });
      expect(await adapter.read.resources.get({ tenantId: "a", id: "late" })).toBeNull();
    });
  });

  it("serializes Promise.all joined commands including a recoverable command failure", async () => {
    await fixture(driver, async (adapter) => {
      await adapter.transaction!(async (transaction) => {
        const results = await Promise.all([
          adapter.execute(resource("first"), { transaction }),
          adapter.execute(
            { type: "schedule.delete", tenantId: "a", scheduleId: "missing" },
            { transaction },
          ),
          adapter.execute(resource("last"), { transaction }),
        ]);
        expect(results).toMatchObject([
          { ok: true },
          { ok: false, reason: "not_found" },
          { ok: true },
        ]);
      });
      expect(await adapter.read.resources.get({ tenantId: "a", id: "first" })).toMatchObject({
        id: "first",
      });
      expect(await adapter.read.resources.get({ tenantId: "a", id: "last" })).toMatchObject({
        id: "last",
      });
    });
  });
});

// The pg executor is stack-kit's now; the adapter maps this code to ADAPTER_ERROR
// transaction_rolled_back (see transactionError in src/internal/driver-errors.ts).
it("rejects a real COMMIT with a ROLLBACK command tag and discards its client", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    await expect(
      fromPg(pool).transaction(async (tx) => {
        await tx.query("SELECT 1 / 0", []).catch(() => {});
        return "lost";
      }),
    ).rejects.toMatchObject({
      code: "TRANSACTION_ROLLED_BACK",
    });
    expect(pool.totalCount).toBe(0);
  } finally {
    await pool.end();
  }
});

it("survives idle_in_transaction_session_timeout in a child process with a sanitized rejection", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  const childPath = fileURLToPath(new URL("../helpers/review2-timeout-child.mjs", import.meta.url));
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [childPath], {
        env: { ...process.env, REVIEW2_DATABASE_URL: url },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
      });
      child.stderr.on("data", (data: Buffer) => {
        stderr += data.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    },
  );
  expect(result).toEqual({ code: 0, stdout: "sanitized rejection\n", stderr: "" });
});
