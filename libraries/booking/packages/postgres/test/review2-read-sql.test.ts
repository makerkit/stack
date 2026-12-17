import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { expect, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { migrationSource } from "../src/internal/migration-source.ts";
import { renderMigration } from "./helpers/render-migration.ts";
import { createBookingReads } from "../src/internal/reads/bookings.ts";
import { createScheduleReads } from "../src/internal/reads/schedules.ts";
import { createBookingTypeReads } from "../src/internal/reads/booking-types.ts";

// Sequential SQL/decoding verification only; concurrency evidence lives in integration.
it("CC1: executes correlated aggregates and preserves ordinal attendee order", async () => {
  const database = new PGlite({ extensions: { btree_gist } });
  try {
    await database.transaction(async (transaction) => {
      await transaction.exec(renderMigration(migrationSource, "Read_SQL"));
    });
    await database.exec(`
      INSERT INTO "Read_SQL".resources (tenant_id, id, kind, name)
      VALUES ('t', 'r', 'person', 'Host');
      INSERT INTO "Read_SQL".schedules (tenant_id, id, name, time_zone)
      VALUES ('t', 's', 'Hours', 'UTC');
      INSERT INTO "Read_SQL".schedule_rules (tenant_id, id, schedule_id, weekday, start_minute, end_minute)
      VALUES ('t', 'rule', 's', 1, 600, 660);
      INSERT INTO "Read_SQL".schedule_overrides (tenant_id, id, schedule_id, date, start_minute, end_minute)
      VALUES ('t', 'override', 's', '2030-02-01', NULL, NULL);
      INSERT INTO "Read_SQL".booking_types (tenant_id, id, name, duration_minutes)
      VALUES ('t', 'bt', 'Visit', 30);
      INSERT INTO "Read_SQL".booking_type_assignments (tenant_id, booking_type_id, resource_id, schedule_id)
      VALUES ('t', 'bt', 'r', 's');
      INSERT INTO "Read_SQL".bookings (tenant_id, id, booking_type_id, status, starts_at, ends_at)
      VALUES ('t', 'b', 'bt', 'confirmed', '2030-02-01T10:00:00.123Z', '2030-02-01T10:30:00.987Z');
      INSERT INTO "Read_SQL".allocations
        (tenant_id, id, booking_id, resource_id, starts_at, ends_at, blocked_starts_at, blocked_ends_at, blocking)
      VALUES ('t', 'a', 'b', 'r', '2030-02-01T10:00:00.123Z', '2030-02-01T10:30:00.987Z', '2030-02-01T10:00:00.123Z', '2030-02-01T10:30:00.987Z', true);
      INSERT INTO "Read_SQL".attendees (ordinal, tenant_id, id, booking_id, name, email)
      VALUES (10, 't', 'a', 'b', 'Tenth', 'ten@example.test'),
             (2, 't', 'z', 'b', 'Second', 'two@example.test');
    `);
    let queries = 0;
    const executor: SqlExecutor = {
      async query<R>(statement: string, params: unknown[]) {
        queries++;
        const result = await database.query(statement, params);
        return { rows: result.rows as R[] };
      },
    };
    const bookings = createBookingReads(executor, "Read_SQL");
    const schedules = createScheduleReads(executor, "Read_SQL");
    const types = createBookingTypeReads(executor, "Read_SQL");
    const booking = await bookings.get({ tenantId: "t", id: "b" });
    expect(booking).toMatchObject({
      startsAt: "2030-02-01T10:00:00.123Z",
      allocations: [{ startsAt: "2030-02-01T10:00:00.123Z", endsAt: "2030-02-01T10:30:00.987Z" }],
      attendees: [{ name: "Second" }, { name: "Tenth" }],
    });
    const schedule = await schedules.get({ tenantId: "t", id: "s" });
    expect(schedule).toMatchObject({
      rules: [{ start: "10:00", end: "11:00" }],
      overrides: [{ date: "2030-02-01", intervals: [] }],
    });
    const type = await types.get({ tenantId: "t", id: "bt" });
    expect(type).toMatchObject({ assignments: [{ resourceId: "r", scheduleId: "s" }] });
    expect((await bookings.list({ tenantId: "t", limit: 1 })).items).toEqual([booking]);
    expect((await schedules.list({ tenantId: "t", limit: 1 })).items).toEqual([schedule]);
    expect((await types.list({ tenantId: "t", limit: 1 })).items).toEqual([type]);
    expect(queries).toBe(6);
  } finally {
    await database.close();
  }
}, 30_000);
