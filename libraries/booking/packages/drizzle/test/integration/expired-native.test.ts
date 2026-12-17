import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgTable } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { expect, inject, it } from "vite-plus/test";
import { drizzleAdapter } from "../../src/drizzle-adapter.ts";

const rows = pgTable("retained_handle_rows", { id: integer().primaryKey() });
const invalid = { code: "VALIDATION_FAILED", details: { reason: "invalid_transaction" } };

it("expires nested builders and prepared statements without expiring the parent session", async () => {
  const pool = new Pool({ connectionString: await getWorkerDatabaseUrl(inject), max: 1 });
  const adapter = drizzleAdapter(drizzle(pool, { schema: { rows } }));
  try {
    await pool.query("CREATE TEMP TABLE retained_handle_rows (id integer PRIMARY KEY)");
    await adapter.transaction!(async (tx) => {
      const saved = await tx.transaction(async (child) => ({
        child,
        prepared: child.insert(rows).values({ id: 1 }).prepare("nested_insert"),
        query: child.query.rows.findMany(),
      }));
      await expect(saved.prepared.execute()).rejects.toMatchObject(invalid);
      await expect(saved.child.insert(rows).values({ id: 2 })).rejects.toMatchObject(invalid);
      await expect(saved.query).rejects.toMatchObject(invalid);
      await tx.insert(rows).values({ id: 3 });
    });
    expect((await pool.query("SELECT * FROM retained_handle_rows")).rows).toEqual([{ id: 3 }]);
  } finally {
    await pool.end();
  }
});

// ADR-0016: retained handles must never operate on a released/reborrowed connection.
it.each([true, false])(
  "expires native builders and prepared queries after success=%s",
  async (success) => {
    const pool = new Pool({ connectionString: await getWorkerDatabaseUrl(inject), max: 1 });
    const adapter = drizzleAdapter(drizzle(pool));
    type Tx = Parameters<Parameters<NonNullable<typeof adapter.transaction>>[0]>[0];
    let saved!: Tx;
    let executePrepared!: () => Promise<unknown>;
    const failure = new Error("application");
    try {
      await pool.query("CREATE TEMP TABLE retained_handle_rows (id integer PRIMARY KEY)");
      const result = adapter.transaction!(async (tx) => {
        saved = tx;
        const prepared = tx.insert(rows).values({ id: 1 }).prepare("retained_insert");
        executePrepared = () => prepared.execute();
        if (!success) throw failure;
      });
      if (success) await result;
      else await expect(result).rejects.toBe(failure);

      const borrower = await pool.connect();
      try {
        await borrower.query("BEGIN");
        await expect(
          saved.execute(sql`INSERT INTO retained_handle_rows VALUES (2)`),
        ).rejects.toMatchObject(invalid);
        await expect(executePrepared()).rejects.toMatchObject(invalid);
        await expect(saved.insert(rows).values({ id: 3 })).rejects.toMatchObject(invalid);
        await expect(saved.transaction(async () => {})).rejects.toMatchObject(invalid);
        expect((await borrower.query("SELECT * FROM retained_handle_rows")).rows).toEqual([]);
      } finally {
        await borrower.query("ROLLBACK");
        borrower.release();
      }
    } finally {
      await pool.end();
    }
  },
);

it("never reactivates the first attempt's handle or prepared query during a retry", async () => {
  const pool = new Pool({ connectionString: await getWorkerDatabaseUrl(inject), max: 1 });
  const adapter = drizzleAdapter(drizzle(pool));
  let usePrevious: (() => Promise<void>) | undefined;
  let attempts = 0;
  try {
    await pool.query("CREATE TEMP TABLE retained_handle_rows (id integer PRIMARY KEY)");
    await adapter.transaction!(async (tx) => {
      attempts++;
      if (usePrevious) {
        await usePrevious();
        await tx.insert(rows).values({ id: 2 });
        return;
      }
      const prepared = tx.insert(rows).values({ id: 1 }).prepare("previous_attempt");
      usePrevious = async () => {
        await expect(prepared.execute()).rejects.toMatchObject(invalid);
        await expect(tx.execute(sql`SELECT 1`)).rejects.toMatchObject(invalid);
      };
      await tx.execute(sql`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001'; END $$`);
    });
    expect(attempts).toBe(2);
    expect((await pool.query("SELECT * FROM retained_handle_rows")).rows).toEqual([{ id: 2 }]);
  } finally {
    await pool.end();
  }
});
