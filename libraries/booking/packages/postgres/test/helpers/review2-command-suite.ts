import { expect, it } from "vite-plus/test";
import type { MigrationClient } from "./session.ts";
import { renderMigration } from "./render-migration.ts";
import {
  insertOnlyCommands,
  insertOnlyHost,
  insertOnlyHostDefault,
} from "./insert-only-commands.ts";

type Fixture = (run: (client: MigrationClient) => Promise<void>) => Promise<void>;
const at = "2030-02-01T00:00:00.123Z";

async function execute(client: MigrationClient, command: object) {
  const result = await client.query("SELECT booking.execute_command($1::jsonb) AS result", [
    JSON.stringify({ v: 1, ...command }),
  ]);
  return result.rows[0]?.result;
}

/** Sequential DEC011 SQL regressions shared by PGlite and real PostgreSQL. No race claims. */
export function review2CommandSuite(fixture: Fixture): void {
  it("CC3/PR3: merges dates, closes days, bumps version/time and rejects stale upserts", async () => {
    await fixture(async (client) => {
      await execute(client, insertOnlyHost());
      const command = insertOnlyCommands("s")[1]!;
      if (command.type !== "schedule.upsert") throw new Error("schedule fixture required");
      await execute(client, { ...command, resourceUpdatedAt: at });
      const override = {
        type: "schedule.setOverrides",
        updatedAt: "2030-02-01T00:00:00.123Z",
        tenantId: "a",
        scheduleId: "s",
        overrides: [{ date: "2030-02-02", intervals: [] }],
        expectedVersion: 1,
      };
      const applied = await client.query(
        "SELECT booking.execute_command($1::jsonb) AS result, statement_timestamp()::text AS command_time",
        [JSON.stringify({ v: 1, ...override })],
      );
      expect(applied.rows[0]?.result).toMatchObject({ ok: true });
      expect(
        (await client.query("SELECT date::text FROM booking.schedule_overrides ORDER BY date"))
          .rows,
      ).toEqual([{ date: "2026-02-10" }, { date: "2030-02-02" }]);
      expect(
        (
          await client.query(
            "SELECT version, updated_at = date_trunc('milliseconds', $1::timestamptz) AS command_time FROM booking.schedules",
            [at],
          )
        ).rows,
      ).toEqual([{ version: 2, command_time: true }]);
      expect(
        await execute(client, { ...command, resourceUpdatedAt: at, expectedVersion: 1 }),
      ).toEqual({ ok: false, reason: "version_mismatch" });
      expect(await execute(client, override)).toEqual({ ok: false, reason: "version_mismatch" });
      expect(await execute(client, { ...override, scheduleId: "missing" })).toEqual({
        ok: false,
        reason: "not_found",
      });
      await expect(execute(client, { ...override, expectedVersion: 0 })).rejects.toMatchObject({
        code: "22023",
      });
      expect(
        await execute(client, {
          ...override,
          expectedVersion: 2,
          overrides: [{ date: "2026-02-10", intervals: [] }],
        }),
      ).toMatchObject({ ok: true });
      expect(
        (
          await client.query(
            "SELECT date::text, start_minute FROM booking.schedule_overrides ORDER BY date",
          )
        ).rows,
      ).toEqual([
        { date: "2026-02-10", start_minute: null },
        { date: "2030-02-02", start_minute: null },
      ]);
      expect(
        await execute(client, { ...override, expectedVersion: 3, overrides: [] }),
      ).toMatchObject({ ok: true });
      expect(
        (await client.query("SELECT count(*)::int AS count FROM booking.schedule_overrides")).rows,
      ).toEqual([{ count: 2 }]);
    });
  });

  it("SV1: requires resourceUpdatedAt and stamps the default with the supplied instant", async () => {
    await fixture(async (client) => {
      await execute(client, insertOnlyHost());
      const command = insertOnlyCommands("s")[1]!;
      await expect(
        execute(client, { ...command, resourceUpdatedAt: undefined }),
      ).rejects.toMatchObject({ code: "22023" });
      expect(await execute(client, { ...command, resourceUpdatedAt: at })).toMatchObject({
        ok: true,
      });
      expect(
        (
          await client.query(
            "SELECT updated_at = $1::timestamptz AS exact FROM booking.resources",
            [at],
          )
        ).rows,
      ).toEqual([{ exact: true }]);
    });
  });

  it("SV3: duplicate slugs return slug_taken without changing the aggregate", async () => {
    await fixture(async (client) => {
      await execute(client, insertOnlyHost());
      await execute(client, insertOnlyHostDefault());
      const command = insertOnlyCommands("first")[2]!;
      if (command.type !== "bookingType.upsert") throw new Error("booking type fixture required");
      await execute(client, { ...command, bookingType: { ...command.bookingType, slug: "same" } });
      await execute(client, {
        ...command,
        bookingType: { ...command.bookingType, id: "second", slug: "other" },
      });
      expect(
        await execute(client, {
          ...command,
          expectedVersion: 1,
          bookingType: { ...command.bookingType, id: "second", slug: "same", assignments: [] },
        }),
      ).toEqual({ ok: false, reason: "slug_taken" });
      expect(
        (await client.query("SELECT slug, version FROM booking.booking_types WHERE id = 'second'"))
          .rows,
      ).toEqual([{ slug: "other", version: 1 }]);
      expect(
        (
          await client.query(
            "SELECT count(*)::int AS count FROM booking.booking_type_assignments WHERE booking_type_id = 'second'",
          )
        ).rows,
      ).toEqual([{ count: 1 }]);
    });
  });

  it("CC6: SQL rejects unknown event types before looking up bookings", async () => {
    await fixture(async (client) => {
      await expect(
        execute(client, {
          type: "booking.setStatus",
          tenantId: "a",
          bookingId: "b",
          expectedVersion: 1,
          idempotency: null,
          status: "cancelled",
          blocking: false,
          cancellation: null,
          event: { id: "e", tenantId: "a", bookingId: "b", type: "future", at, payload: {} },
        }),
      ).rejects.toMatchObject({ code: "22023" });
    });
  });

  it("DEC011(8): omitted booking windows receive the non-null rolling default", async () => {
    await fixture(async (client) => {
      await client.query(
        "INSERT INTO booking.booking_types (tenant_id, id, name, duration_minutes) VALUES ('a', 'bt', 'Meeting', 30)",
      );
      expect((await client.query("SELECT booking_window FROM booking.booking_types")).rows).toEqual(
        [{ booking_window: { kind: "rolling", days: 365 } }],
      );
      await expect(
        client.query("UPDATE booking.booking_types SET booking_window = NULL"),
      ).rejects.toMatchObject({ code: "23502" });
    });
  });

  it("PR8: revokes every default ACL grantee except the owner", async () => {
    await fixture(async (client) => {
      await client.query("BEGIN");
      try {
        // Roles are cluster-wide; serialize setup and roll back all role/default changes.
        await client.query("SELECT pg_advisory_xact_lock(916, 16)");
        for (const role of ["web_anon", "authenticator"]) {
          const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
          if (existing.rows.length === 0) await client.query(`CREATE ROLE ${role} NOLOGIN`);
        }
        await client.query(
          "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO web_anon, authenticator",
        );
        await client.query(renderMigration(undefined, "role_defaults"));
        const grants = await client.query(`SELECT role.rolname
          FROM pg_proc AS procedure
          JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
          CROSS JOIN LATERAL aclexplode(procedure.proacl) AS privilege
          LEFT JOIN pg_roles AS role ON role.oid = privilege.grantee
          WHERE namespace.nspname = 'role_defaults'
            AND procedure.proname = 'execute_command'
            AND privilege.privilege_type = 'EXECUTE'
            AND privilege.grantee <> procedure.proowner`);
        expect(grants.rows).toEqual([]);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  it("MP10: stores numeric attendee ordinals for twelve input attendees", async () => {
    await fixture(async (client) => {
      await execute(client, insertOnlyHost());
      await execute(client, insertOnlyHostDefault());
      await execute(client, insertOnlyCommands("bt")[2]!);
      const startsAt = "2030-02-10T09:00:00.000Z";
      const endsAt = "2030-02-10T09:30:00.000Z";
      const names = Array.from({ length: 12 }, (_, index) => `n${index}`);
      expect(
        await execute(client, {
          type: "booking.create",
          tenantId: "a",
          idempotency: null,
          booking: {
            id: "b",
            tenantId: "a",
            bookingTypeId: "bt",
            status: "confirmed",
            version: 1,
            startsAt,
            endsAt,
            createdAt: at,
            updatedAt: at,
            cancellation: null,
            metadata: {},
            allocations: [
              {
                resourceId: "host",
                startsAt,
                endsAt,
                blockedStartsAt: startsAt,
                blockedEndsAt: endsAt,
              },
            ],
            attendees: names.map((name) => ({
              name,
              email: `${name}@example.com`,
              timeZone: null,
              externalId: null,
              role: "attendee",
              metadata: {},
            })),
          },
          event: { id: "e", tenantId: "a", bookingId: "b", type: "created", at, payload: {} },
        }),
      ).toMatchObject({ ok: true });
      expect(
        (await client.query("SELECT name FROM booking.attendees ORDER BY ordinal")).rows,
      ).toEqual(names.map((name) => ({ name })));
    });
  });
}
