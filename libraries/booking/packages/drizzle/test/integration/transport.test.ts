import { withPool } from "../helpers/pool.ts";
import { createRequire } from "node:module";
import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, inject, it } from "vite-plus/test";
import { query } from "../../src/internal/query.ts";

// Transport-only fixtures: no domain queries or production DDL are duplicated here.
describe("US003 real Drizzle transport (ADR-0016, R3/R6)", () => {
  it("round-trips JSON, arrays, reordered parameters and timestamps on db and tx", async () => {
    const url = await getWorkerDatabaseUrl(inject);

    await withPool(url, async (pool) => {
      const database = drizzle(pool);
      const metadata = { label: "O'Reilly \\ 東京 $1; SELECT 1; --", nested: [null, true] };
      const instant = "2026-11-01T05:30:00.123Z";
      const text = `
        SELECT $2::timestamptz AS instant,
          $1::text::jsonb AS payload,
          $3::text[] AS labels,
          $1::text::jsonb AS repeated,
          '$99' AS literal /* $88 */
      `;
      const parameters = [JSON.stringify(metadata), instant, ["one", "two"]];
      const expected = {
        rows: [
          {
            instant: "2026-11-01 05:30:00.123+00",
            payload: metadata,
            labels: ["one", "two"],
            repeated: metadata,
            literal: "$99",
          },
        ],
      };

      await query(database, "SET TIME ZONE 'UTC'", []);
      expect(await query(database, text, parameters)).toEqual(expected);
      await database.transaction(async (tx) => {
        expect(await query(tx, text, parameters)).toEqual(expected);
      });
    });
  });

  it.each(["ESM", "CJS"])("DZ1 exposes real %s wrapped constraint diagnostics", async (build) => {
    const url = await getWorkerDatabaseUrl(inject);

    await withPool(url, async (pool) => {
      const require = createRequire(import.meta.url);
      const cjs =
        require("drizzle-orm/node-postgres") as typeof import("drizzle-orm/node-postgres");
      const createDatabase = build === "CJS" ? cjs.drizzle : drizzle;
      const database = createDatabase(pool);

      await database.transaction(async (tx) => {
        await query(
          tx,
          `
          CREATE TEMPORARY TABLE us003_transport (
            id integer CONSTRAINT us003_transport_unique PRIMARY KEY
          ) ON COMMIT DROP
        `,
          [],
        );
        await query(tx, "INSERT INTO us003_transport VALUES ($1)", [1]);

        const failedInsert = tx.transaction(async (nested) => {
          await query(nested, "INSERT INTO us003_transport VALUES ($1)", [1]);
        });

        await expect(failedInsert).rejects.toMatchObject({
          code: "23505",
          constraint: "us003_transport_unique",
        });
        await expect(failedInsert).rejects.not.toHaveProperty("query");
        expect(await query(tx, "SELECT id FROM us003_transport", [])).toEqual({
          rows: [{ id: 1 }],
        });
      });
    });
  });
});
