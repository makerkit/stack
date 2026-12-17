import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { withPool } from "../helpers/pool.ts";
import { randomUUID } from "node:crypto";
import { getWorkerDatabaseUrl, quoteIdent } from "@makerkit/booking-testing/integration";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, text } from "drizzle-orm/pg-core";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createTransactionExecutor } from "../../src/internal/transaction-executor.ts";
import { describe, expect, inject, it } from "vite-plus/test";
import { createBookingSchema } from "../../src/schema.ts";

const applicationResources = pgTable("us002_app_resources", {
  tenantId: text("tenant_id").notNull(),
  resourceId: text("resource_id").notNull(),
  label: text("label").notNull(),
});

// Only fixtures write SQL directly; the published tables support read-only usage.
async function seedJoinFixtures(
  client: SqlExecutor,
  schemaName: string,
  tenant: string,
): Promise<void> {
  const schema = quoteIdent(schemaName);
  const tenants = [tenant, `${tenant}_other`];
  const instant = "2026-11-01T05:30:00.123Z";

  await client.query("SET LOCAL TIME ZONE 'UTC'", []);
  await client.query(
    `
    CREATE TEMPORARY TABLE us002_app_resources (
      tenant_id text NOT NULL,
      resource_id text NOT NULL,
      label text NOT NULL
    ) ON COMMIT DROP
  `,
    [],
  );
  await client.query(
    `
    INSERT INTO us002_app_resources (tenant_id, resource_id, label)
    VALUES ($1, 'resource', 'App A'), ($2, 'resource', 'App B')
  `,
    tenants,
  );
  await client.query(
    `
    INSERT INTO ${schema}.resources (tenant_id, id, kind, name, created_at, updated_at)
    VALUES ($1, 'resource', 'person', 'Tenant A', $3, $3),
           ($2, 'resource', 'person', 'Tenant B', $3, $3)
  `,
    [...tenants, instant],
  );
  await client.query(
    `
    INSERT INTO ${schema}.schedules (tenant_id, id, resource_id, name, time_zone, created_at, updated_at)
    VALUES ($1, 'schedule', 'resource', 'Schedule A', 'America/New_York', $3, $3),
           ($2, 'schedule', 'resource', 'Schedule B', 'Asia/Kathmandu', $3, $3)
  `,
    [...tenants, instant],
  );
  await client.query(
    `
    UPDATE ${schema}.resources
    SET default_schedule_id = 'schedule'
    WHERE tenant_id IN ($1, $2)
  `,
    tenants,
  );
  await client.query(
    `
    INSERT INTO ${schema}.schedule_overrides (tenant_id, id, schedule_id, date)
    VALUES ($1, 'override', 'schedule', '2026-11-01')
  `,
    [tenant],
  );
}

describe("US002 PostgreSQL read joins (ADR-0016, EC018/EC019)", () => {
  it.each(["booking", "Booking_Custom"])(
    "executes tenant-qualified application joins in %s",
    async (schemaName) => {
      await withPool(await getWorkerDatabaseUrl(inject), async (pool, client) => {
        await migrate({ executor: fromPg(client), migrations, schema: schemaName });
        const tenant = `us002_${randomUUID()}`;
        const tables = createBookingSchema({ schema: schemaName });
        const db = drizzle(pool);

        // Roll back fixed fixture rows so this story never leaves data for other tests.
        const rollback = new Error("Rollback join fixtures");
        await expect(
          db.transaction(async (tx) => {
            await seedJoinFixtures(createTransactionExecutor(tx), schemaName, tenant);

            const rows = await tx
              .select({
                label: applicationResources.label,
                resource: tables.resources.name,
                schedule: tables.schedules.name,
                date: tables.scheduleOverrides.date,
                startMinute: tables.scheduleOverrides.startMinute,
                version: tables.resources.version,
                createdAt: tables.resources.createdAt,
                metadata: tables.resources.metadata,
              })
              .from(applicationResources)
              .innerJoin(
                tables.resources,
                and(
                  eq(applicationResources.tenantId, tables.resources.tenantId),
                  eq(applicationResources.resourceId, tables.resources.id),
                ),
              )
              .innerJoin(
                tables.schedules,
                and(
                  eq(tables.resources.tenantId, tables.schedules.tenantId),
                  eq(tables.resources.defaultScheduleId, tables.schedules.id),
                ),
              )
              .innerJoin(
                tables.scheduleOverrides,
                and(
                  eq(tables.scheduleOverrides.tenantId, tables.schedules.tenantId),
                  eq(tables.scheduleOverrides.scheduleId, tables.schedules.id),
                ),
              )
              .where(eq(tables.resources.tenantId, tenant));
            expect(rows).toEqual([
              {
                label: "App A",
                resource: "Tenant A",
                schedule: "Schedule A",
                date: "2026-11-01",
                startMinute: null,
                version: 1,
                createdAt: "2026-11-01 05:30:00.123+00",
                metadata: {},
              },
            ]);
            throw rollback;
          }),
        ).rejects.toBe(rollback);
      });
    },
  );
});
