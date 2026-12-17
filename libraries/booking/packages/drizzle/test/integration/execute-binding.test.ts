import { withPool } from "../helpers/pool.ts";
import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, inject, it } from "vite-plus/test";
import { boundQuery, expectedRows } from "../spikes/execute-binding-fixture.ts";

describe("US001 node-postgres execute binding (ADR-0016, R3/R6)", () => {
  it("round-trips compiled JSON/timestamptz through db.execute and tx.execute", async () => {
    const url = await getWorkerDatabaseUrl(inject);

    await withPool(url, async (pool) => {
      const db = drizzle(pool);
      await db.execute(sql`SET TIME ZONE 'UTC'`);

      const rootResult = await db.execute(boundQuery());
      expect(rootResult).toMatchObject({ command: "SELECT", rowCount: 1, rows: expectedRows });
      expect(Array.isArray(rootResult)).toBe(false);
      expect(rootResult.fields.map((field) => field.name)).toEqual(["payload", "instant"]);

      await db.transaction(async (tx) => {
        const transactionResult = await tx.execute(boundQuery());
        expect(transactionResult).toMatchObject({
          command: "SELECT",
          rowCount: 1,
          rows: expectedRows,
        });
        expect(Array.isArray(transactionResult)).toBe(false);
      });
    });
  });

  it("preserves wrapped 23P01 diagnostics and recovers using native nested transactions", async () => {
    const url = await getWorkerDatabaseUrl(inject);

    await withPool(url, async (pool) => {
      const db = drizzle(pool);

      await db.transaction(async (tx) => {
        // A session-local table avoids touching shipped booking schema or other stories' fixtures.
        await tx.execute(sql`
          CREATE TEMPORARY TABLE us001_allocations (
            resource_id text NOT NULL,
            blocked tstzrange NOT NULL,
            CONSTRAINT us001_allocations_no_overlap
              EXCLUDE USING gist (resource_id WITH =, blocked WITH &&)
          ) ON COMMIT DROP
        `);
        await tx.execute(sql`
          INSERT INTO us001_allocations (resource_id, blocked)
          VALUES ('resource', tstzrange('2026-11-16T10:00:00Z', '2026-11-16T11:00:00Z', '[)'))
        `);

        const conflictingCommand = tx.transaction(async (nested) => {
          // This command-local row must also disappear when the later statement fails.
          await nested.execute(sql`
            INSERT INTO us001_allocations (resource_id, blocked)
            VALUES ('rolled-back', tstzrange('2026-11-16T10:00:00Z', '2026-11-16T11:00:00Z', '[)'))
          `);
          await nested.execute(sql`
            INSERT INTO us001_allocations (resource_id, blocked)
            VALUES ('resource', tstzrange('2026-11-16T10:30:00Z', '2026-11-16T11:30:00Z', '[)'))
          `);
        });

        await expect(conflictingCommand).rejects.toBeInstanceOf(DrizzleQueryError);
        await expect(conflictingCommand).rejects.toMatchObject({
          cause: { code: "23P01", constraint: "us001_allocations_no_overlap" },
        });

        const remaining = await tx.execute(sql`
          SELECT resource_id
          FROM us001_allocations
          ORDER BY resource_id
        `);
        expect(remaining.rows).toEqual([{ resource_id: "resource" }]);

        // C37/D2: touching half-open ranges remain valid after the failed savepoint.
        await tx.transaction(async (nested) => {
          await nested.execute(sql`
            INSERT INTO us001_allocations (resource_id, blocked)
            VALUES ('resource', tstzrange('2026-11-16T11:00:00Z', '2026-11-16T12:00:00Z', '[)'))
          `);
        });
        const count = await tx.execute(
          sql`SELECT count(*)::integer AS count FROM us001_allocations`,
        );
        expect(count.rows).toEqual([{ count: 2 }]);
      });

      // Reaching this statement also proves that the outer transaction committed successfully.
      expect((await db.execute(sql`SELECT 1 AS usable`)).rows).toEqual([{ usable: 1 }]);
    });
  });
});
