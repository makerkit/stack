import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { expect, inject, it } from "vite-plus/test";
import { postgresAdapter } from "../../src/index.ts";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { migrate } from "../helpers/session.ts";

interface PlanNode {
  "Index Name"?: string;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}

function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

it("uses bounded index scans for bytewise cursors and recent booking overlap windows", async () => {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    const schema = "read_index_plans";
    let captured!: { statement: string; values: unknown[] };
    const executor: SqlExecutor = {
      async query<R>(statement: string, values: unknown[]) {
        captured = { statement, values };
        const result = await client.query(statement, values);
        return { rows: result.rows as R[] };
      },
    };
    const adapter = postgresAdapter(executor, { schema });
    async function expectIndex(name: string) {
      const result = await client.query(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${captured.statement}`,
        captured.values,
      );
      const plan = nodes(result.rows[0]["QUERY PLAN"][0].Plan as PlanNode);
      expect(plan.some((node) => node["Index Name"] === name)).toBe(true);
      expect(
        plan.reduce((total, node) => total + (node["Rows Removed by Filter"] ?? 0), 0),
      ).toBeLessThan(200);
    }
    try {
      await migrate({ client, schema });
      await client.query(`INSERT INTO ${schema}.resources (tenant_id, id, kind, name)
        SELECT 'scale', lpad(i::text, 9, '0'), 'room', 'Room' FROM generate_series(1, 20000) i`);
      await client.query(`INSERT INTO ${schema}.booking_types (tenant_id, id, name, duration_minutes)
        VALUES ('scale', 'type', 'Visit', 30)`);
      await client.query(`INSERT INTO ${schema}.bookings (tenant_id, id, booking_type_id, status, starts_at, ends_at)
        SELECT 'scale', lpad(i::text, 9, '0'), 'type', 'confirmed',
          '2025-01-01T00:00:00Z'::timestamptz + i * interval '1 hour',
          '2025-01-01T00:30:00Z'::timestamptz + i * interval '1 hour'
        FROM generate_series(1, 20000) i`);
      await client.query(`ANALYZE ${schema}.resources`);
      await client.query(`ANALYZE ${schema}.bookings`);
      const first = await adapter.read.resources.list({ tenantId: "scale", limit: 100 });
      await expectIndex("resources_page_idx");
      const second = await adapter.read.resources.list({
        tenantId: "scale",
        limit: 100,
        cursor: first.nextCursor!,
      });
      expect(second.items[0]?.id).toBe("000000101");
      await expectIndex("resources_page_idx");

      await adapter.read.bookings.list({ tenantId: "scale", limit: 100 });
      await expectIndex("bookings_page_idx");
      const epoch = Date.UTC(2025, 0, 1);
      const recent = await adapter.read.bookings.list({
        tenantId: "scale",
        limit: 100,
        range: {
          startsAt: new Date(epoch + 19950 * 3_600_000).toISOString(),
          endsAt: new Date(epoch + 20000 * 3_600_000).toISOString(),
        },
      });
      expect(recent.items).toHaveLength(50);
      await expectIndex("bookings_overlap_idx");
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });
});
