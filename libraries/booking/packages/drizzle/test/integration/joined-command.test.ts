import { migrate, runOnSession } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { withPool } from "../helpers/pool.ts";
import type { BookingAdapter, BookingCommand } from "@makerkit/booking/adapter";
import { migrations, postgresAdapter } from "@makerkit/booking-postgres";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { pgSchema, text } from "drizzle-orm/pg-core";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { createTransactionExecutor } from "../../src/internal/transaction-executor.ts";

const schema = "us005_joined_command";
const applicationRows = pgSchema(schema).table("application_rows", {
  id: text("id").primaryKey(),
});
const at = "2026-02-10T09:00:00.000Z";
const end = "2026-02-10T09:30:00.000Z";

function create(
  id: string,
  startsAt = at,
  endsAt = end,
): Extract<BookingCommand, { type: "booking.create" }> {
  return {
    type: "booking.create",
    tenantId: "tenant",
    idempotency: {
      scope: "create",
      key: id,
      requestHash: id,
      expiresAt: "9999-01-01T00:00:00.000Z",
    },
    booking: {
      id,
      tenantId: "tenant",
      bookingTypeId: "visit",
      status: "confirmed",
      startsAt,
      endsAt,
      version: 1,
      metadata: {},
      cancellation: null,
      createdAt: at,
      updatedAt: at,
      allocations: [
        { resourceId: "host", startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt },
      ],
      attendees: [
        {
          name: "Guest",
          email: "guest@example.test",
          timeZone: null,
          externalId: null,
          role: null,
          metadata: {},
        },
      ],
    },
    event: {
      id: `${id}:created`,
      tenantId: "tenant",
      bookingId: id,
      type: "created",
      at,
      payload: { v: 1 },
    },
  };
}

const countsQuery = `
    SELECT
      (SELECT count(*)::int FROM ${schema}.bookings WHERE tenant_id = 'tenant') AS bookings,
      (SELECT count(*)::int FROM ${schema}.allocations WHERE tenant_id = 'tenant') AS allocations,
      (SELECT count(*)::int FROM ${schema}.attendees WHERE tenant_id = 'tenant') AS attendees,
      (SELECT count(*)::int FROM ${schema}.booking_events WHERE tenant_id = 'tenant') AS events,
      (SELECT count(*)::int FROM ${schema}.idempotency_keys WHERE tenant_id = 'tenant') AS keys,
      (SELECT count(*)::int FROM ${schema}.application_rows) AS application
  `;

/** Counts committed rows from an independent connection. */
async function commandCounts(client: Client) {
  const result = await client.query(countsQuery);

  return result.rows[0] as Record<string, number>;
}

/** Counts rows as the caller's own transaction sees them, uncommitted writes included. */
async function transactionCounts(tx: {
  execute(query: ReturnType<typeof sql.raw>): Promise<unknown>;
}) {
  const result = (await tx.execute(sql.raw(countsQuery))) as { rows: Record<string, number>[] };

  return result.rows[0];
}

const emptyCounts = {
  bookings: 0,
  allocations: 0,
  attendees: 0,
  events: 0,
  keys: 0,
  application: 0,
};
const committedCounts = {
  bookings: 1,
  allocations: 1,
  attendees: 1,
  events: 1,
  keys: 1,
  application: 1,
};

async function fixture(
  run: (context: {
    database: NodePgDatabase;
    adapter: BookingAdapter<SqlExecutor>;
    client: Client;
    url: string;
  }) => Promise<void>,
): Promise<void> {
  const url = await getWorkerDatabaseUrl(inject);

  await withPool(url, async (pool, client) => {
    await migrate({ executor: fromPg(client), migrations, schema });

    try {
      await client.query(`
        CREATE TABLE ${schema}.application_rows (id text PRIMARY KEY);
        INSERT INTO ${schema}.resources (tenant_id, id, kind, name)
        VALUES ('tenant', 'host', 'person', 'Host');
        INSERT INTO ${schema}.booking_types (tenant_id, id, name, duration_minutes)
        VALUES ('tenant', 'visit', 'Visit', 30)
      `);

      // Enable joining at the delegated boundary, but fail if a joined call uses root I/O.
      const adapter = postgresAdapter(
        {
          async query() {
            throw new Error("Unexpected root query");
          },
          async transaction() {
            throw new Error("Unexpected owned transaction");
          },
        },
        { schema },
      );

      await run({ database: drizzle(pool), adapter, client, url });
    } finally {
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });
}

// ADR-0016/0020; R1/R3. Original fixtures cover C37/D2 and C39/D7 behavior.
describe("US005 native joined commands", () => {
  it("orders other session users after the complete command across executor wrappers", async () => {
    await fixture(async ({ database, adapter, client }) => {
      await database.transaction(async (tx) => {
        const transaction = createTransactionExecutor(tx);
        const observer = createTransactionExecutor(tx);
        const [result, counts] = await Promise.all([
          adapter.execute(create("winner"), { transaction }),
          runOnSession(observer, () => transactionCounts(tx)),
        ]);

        expect(result).toMatchObject({ ok: true });
        expect(counts).toEqual({ ...committedCounts, application: 0 });
      });
      expect(await commandCounts(client)).toEqual({ ...committedCounts, application: 0 });
    });
  });

  it("commits booking and application rows together, with independent visibility", async () => {
    await fixture(async ({ database, adapter, url }) => {
      await database.transaction(async (tx) => {
        await tx.insert(applicationRows).values({ id: "caller" });
        expect(
          await adapter.execute(create("booking"), {
            transaction: createTransactionExecutor(tx),
          }),
        ).toMatchObject({ ok: true });

        await withClient(url, async (observer) => {
          expect(await commandCounts(observer)).toEqual(emptyCounts);
        });
      });

      await withClient(url, async (observer) => {
        expect(await commandCounts(observer)).toEqual(committedCounts);
      });
    });
  });

  it("rolls back successful booking and application writes when the caller throws (EC010)", async () => {
    await fixture(async ({ database, adapter, url }) => {
      const failure = new Error("Abort caller callback");

      await expect(
        database.transaction(async (tx) => {
          await tx.insert(applicationRows).values({ id: "caller" });
          expect(
            await adapter.execute(create("booking"), {
              transaction: createTransactionExecutor(tx),
            }),
          ).toMatchObject({ ok: true });
          throw failure;
        }),
      ).rejects.toBe(failure);

      await withClient(url, async (observer) => {
        expect(await commandCounts(observer)).toEqual(emptyCounts);
      });
    });
  });

  it("C39/D7 and C37/D2: recovers from overlaps and containment, accepts touching ranges", async () => {
    await fixture(async ({ database, adapter, client, url }) => {
      await database.transaction(async (tx) => {
        await tx.insert(applicationRows).values({ id: "caller" });
        const transaction = createTransactionExecutor(tx);
        expect(await adapter.execute(create("winner"), { transaction })).toMatchObject({
          ok: true,
        });
        const before = await commandCounts(client);

        const conflicts = [
          create("overlap", "2026-02-10T09:15:00.000Z", "2026-02-10T09:45:00.000Z"),
          create("contains", "2026-02-10T08:45:00.000Z", "2026-02-10T09:45:00.000Z"),
          create("contained", "2026-02-10T09:05:00.000Z", "2026-02-10T09:25:00.000Z"),
        ];

        for (const conflict of conflicts) {
          expect(await adapter.execute(conflict, { transaction })).toEqual({
            ok: false,
            reason: "conflict",
          });
          expect(await commandCounts(client)).toEqual(before);
        }

        expect(
          await adapter.execute(create("touching", end, "2026-02-10T10:00:00.000Z"), {
            transaction,
          }),
        ).toMatchObject({ ok: true });
        await tx.insert(applicationRows).values({ id: "after-conflicts" });
      });

      await withClient(url, async (observer) => {
        expect(await commandCounts(observer)).toEqual({
          bookings: 2,
          allocations: 2,
          attendees: 2,
          events: 2,
          keys: 2,
          application: 2,
        });
      });
    });
  });

  it.each(["P0001", "40P01", "40001"])(
    "rolls back late %s failures without retry and preserves caller work (EC009/EC013)",
    async (code) => {
      await fixture(async ({ database, adapter, client, url }) => {
        // Sequences are not rolled back, so this records attempts across failed savepoints.
        await client.query(`
          CREATE SEQUENCE ${schema}.attempts;
          CREATE FUNCTION ${schema}.fail_event() RETURNS trigger
          LANGUAGE plpgsql AS $body$
          BEGIN
            PERFORM nextval('${schema}.attempts');
            RAISE EXCEPTION USING ERRCODE = '${code}', MESSAGE = 'private injected failure';
          END
          $body$;
          CREATE TRIGGER fail_event BEFORE INSERT ON ${schema}.booking_events
          FOR EACH ROW EXECUTE FUNCTION ${schema}.fail_event()
        `);

        await database.transaction(async (tx) => {
          await tx.insert(applicationRows).values({ id: "caller" });
          await expect(
            adapter.execute(create("failed"), {
              transaction: createTransactionExecutor(tx),
            }),
          ).rejects.toMatchObject({
            code: code === "P0001" ? "ADAPTER_ERROR" : "CONCURRENCY_RETRY_EXHAUSTED",
            retryable: code !== "P0001",
          });
          // The caller's row is uncommitted, so only its own transaction can see it.
          expect(await transactionCounts(tx)).toEqual({ ...emptyCounts, application: 1 });
          expect(
            (
              await tx.execute(
                sql.raw(`SELECT last_value::int AS attempts FROM ${schema}.attempts`),
              )
            ).rows,
          ).toEqual([{ attempts: 1 }]);
          await tx.insert(applicationRows).values({ id: "after-failure" });
        });

        await withClient(url, async (observer) => {
          expect(await commandCounts(observer)).toEqual({ ...emptyCounts, application: 2 });
        });
      });
    },
  );
});
