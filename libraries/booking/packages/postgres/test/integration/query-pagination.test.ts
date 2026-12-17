import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { describe, expect, inject, it } from "vite-plus/test";
import { finishPage } from "../../src/internal/cursor.ts";
import {
  createReadDatabase,
  paginateQuery,
  tenantSelect,
} from "../../src/internal/reads/compiler.ts";
import { renderMigration } from "../helpers/render-migration.ts";
import { migrationSource } from "../../src/internal/migration-source.ts";
import { allocationTimes, seedSchema } from "../fixtures/schema-seed.ts";

// ADR-0016; DEC022; R5. Fixed fixtures, real PostgreSQL only.
describe("compiled keyset pagination (PostgreSQL 14/16/18)", () => {
  it("paginates tied booking timestamps after deletion without crossing tenants", async () => {
    await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(renderMigration(migrationSource, "us006_pagination"));
        await seedSchema(client, "us006_pagination");
        await client.query("SET LOCAL TIME ZONE 'Asia/Kolkata'");
        const db = createReadDatabase("us006_pagination");
        const context = { collection: "bookings" as const, tenantId: "a", filters: {} };
        const root = tenantSelect(db, "bookings", "a").select("id");
        const first = paginateQuery(root, context, { limit: 2 }).compile();
        const result = await client.query<{ id: string }>(first.sql, [...first.parameters]);
        const page = finishPage(result.rows, 2, context, (row) => ({
          id: row.id,
          startsAt: allocationTimes.startsAt,
        }));
        expect(page.items).toEqual([{ id: "a-booking" }, { id: "b1" }]);
        expect(page.nextCursor).not.toBeNull();
        await client.query(
          "DELETE FROM us006_pagination.bookings WHERE tenant_id = $1 AND id = $2",
          ["a", "b1"],
        );
        const second = paginateQuery(root, context, {
          limit: 2,
          cursor: page.nextCursor!,
        }).compile();
        const remaining = await client.query<{ id: string }>(second.sql, [...second.parameters]);
        expect(
          finishPage(remaining.rows, 2, context, (row) => ({
            id: row.id,
            startsAt: allocationTimes.startsAt,
          })),
        ).toEqual({ items: [{ id: "b2" }, { id: "b3" }], nextCursor: null });
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });
});
