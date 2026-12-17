import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { withPool } from "../helpers/pool.ts";
import type { BookingCommand, BookingReads } from "@makerkit/booking/adapter";
import { migrations, postgresAdapter } from "@makerkit/booking-postgres";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { describe, expect, inject, it, vi } from "vite-plus/test";
import { createReads } from "../../src/internal/reads.ts";
import { createTransactionExecutor } from "../../src/internal/transaction-executor.ts";
import { createBookingSchema } from "../../src/schema.ts";

type NativeTransaction = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];
const schema = "us007_transaction_reads";
const tables = createBookingSchema({ schema });
const expiresAt = "9999-01-01T00:00:00.789Z";

function bookingCommand(tenantId: string, startsAt: string, endsAt: string): BookingCommand {
  return {
    type: "booking.create",
    tenantId,
    idempotency: { scope: "create", key: "same-key", requestHash: tenantId, expiresAt },
    booking: {
      tenantId,
      id: "booking",
      bookingTypeId: "visit",
      status: "confirmed",
      version: 1,
      startsAt,
      endsAt,
      createdAt: startsAt,
      updatedAt: startsAt,
      metadata: { tenantId },
      cancellation: null,
      allocations: [
        { resourceId: "host", startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt },
      ],
      attendees: [
        {
          name: tenantId,
          email: `${tenantId}@example.test`,
          timeZone: null,
          externalId: null,
          role: null,
          metadata: {},
        },
      ],
    },
    event: {
      tenantId,
      id: "created",
      bookingId: "booking",
      type: "created",
      at: startsAt,
      payload: { tenantId },
    },
  };
}

async function writeConfiguration(tx: NativeTransaction, tenantId: string, createdAt: string) {
  await tx.insert(tables.resources).values({
    tenantId,
    id: "host",
    kind: "person",
    name: tenantId,
    createdAt,
    updatedAt: createdAt,
  });
  await tx.insert(tables.schedules).values({
    tenantId,
    id: "schedule",
    resourceId: "host",
    name: tenantId,
    timeZone: "Asia/Kathmandu",
    createdAt,
    updatedAt: createdAt,
  });
  await tx.insert(tables.scheduleRules).values({
    tenantId,
    id: "rule",
    scheduleId: "schedule",
    weekday: 1,
    startMinute: 540,
    endMinute: 600,
  });
  await tx.insert(tables.scheduleOverrides).values({
    tenantId,
    id: "override",
    scheduleId: "schedule",
    date: "2026-11-01",
    startMinute: null,
    endMinute: null,
  });
  await tx.insert(tables.bookingTypes).values({
    tenantId,
    id: "visit",
    name: tenantId,
    durationMinutes: 30,
    // The column is nullable for legacy rows, but readers reject a null window (PRD 09 DEC004).
    bookingWindow: { kind: "rolling", days: 30 },
    createdAt,
    updatedAt: createdAt,
  });
  await tx
    .insert(tables.bookingTypeAssignments)
    .values({ tenantId, bookingTypeId: "visit", resourceId: "host", scheduleId: "schedule" });
}

async function readAll<Tx>(
  reads: BookingReads<Tx>,
  tenantId: string,
  startsAt: string,
  endsAt: string,
  options?: { transaction?: Tx },
) {
  const identity = { tenantId, id: "host" };
  const page = { tenantId, limit: 10 };

  return {
    resource: await reads.resources.get(identity, options),
    resources: await reads.resources.list({ ...page, kind: "person" }, options),
    schedule: await reads.schedules.get({ tenantId, id: "schedule" }, options),
    schedules: await reads.schedules.list({ ...page, resourceId: "host", shared: false }, options),
    bookingType: await reads.bookingTypes.get({ tenantId, id: "visit" }, options),
    bookingTypes: await reads.bookingTypes.list(page, options),
    booking: await reads.bookings.get({ tenantId, id: "booking" }, options),
    bookings: await reads.bookings.list(
      {
        ...page,
        resourceId: "host",
        bookingTypeId: "visit",
        status: "confirmed",
        range: { startsAt, endsAt },
      },
      options,
    ),
    blocking: await reads.bookings.findBlocking(
      {
        tenantId,
        resourceIds: ["host"],
        range: { startMs: Date.parse(startsAt), endMs: Date.parse(endsAt) },
      },
      options,
    ),
    events: await reads.events.list({ tenantId, bookingId: "booking" }, options),
    idempotency: await reads.idempotency.find(
      { tenantId, scope: "create", key: "same-key" },
      options,
    ),
  };
}

const emptyPage = { items: [], nextCursor: null };
const emptyReads = {
  resource: null,
  resources: emptyPage,
  schedule: null,
  schedules: emptyPage,
  bookingType: null,
  bookingTypes: emptyPage,
  booking: null,
  bookings: emptyPage,
  blocking: { blocked: [] },
  events: { events: [] },
  idempotency: null,
};

function expectVisible(
  result: Awaited<ReturnType<typeof readAll>>,
  tenantId: string,
  startsAt: string,
  endsAt: string,
) {
  expect(result.resource).toMatchObject({
    tenantId,
    name: tenantId,
    createdAt: startsAt,
    updatedAt: startsAt,
    version: 1,
  });
  expect(result.schedule).toMatchObject({
    tenantId,
    name: tenantId,
    createdAt: startsAt,
    timeZone: "Asia/Kathmandu",
    rules: [{ weekday: 1, start: "09:00", end: "10:00" }],
    overrides: [{ date: "2026-11-01", intervals: [] }],
  });
  expect(result.bookingType).toMatchObject({
    tenantId,
    name: tenantId,
    createdAt: startsAt,
    assignments: [{ resourceId: "host", scheduleId: "schedule" }],
  });
  expect(result.booking).toMatchObject({
    tenantId,
    startsAt,
    endsAt,
    createdAt: startsAt,
    updatedAt: startsAt,
    metadata: { tenantId },
    allocations: [
      { resourceId: "host", startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt },
    ],
    attendees: [{ name: tenantId }],
  });
  expect(result.resources).toEqual({ items: [result.resource], nextCursor: null });
  expect(result.schedules).toEqual({ items: [result.schedule], nextCursor: null });
  expect(result.bookingTypes).toEqual({ items: [result.bookingType], nextCursor: null });
  expect(result.bookings).toEqual({ items: [result.booking], nextCursor: null });
  expect(result.blocking).toEqual({
    blocked: [
      {
        resourceId: "host",
        bookingId: "booking",
        startMs: Date.parse(startsAt),
        endMs: Date.parse(endsAt),
      },
    ],
  });
  expect(result.events).toEqual({
    events: [
      {
        id: "created",
        tenantId,
        bookingId: "booking",
        type: "created",
        at: startsAt,
        payload: { tenantId },
        // Per-booking order (review round 3, DEC013): the booking's version after the write.
        sequence: 1,
      },
    ],
  });
  expect(result.idempotency).toEqual({
    scope: "create",
    key: "same-key",
    requestHash: tenantId,
    bookingId: "booking",
    expiresAt,
  });
}

// ADR-0016/0020, R5/R6; original fixtures for EC011/017/019.
describe("US007 transaction read visibility", () => {
  it.each([
    ["New York spring gap", "2026-03-08T01:59:59.123-05:00", "2026-03-08T03:30:00.456-04:00"],
    [
      "New York repeated fall hour",
      "2026-11-01T01:30:00.123-04:00",
      "2026-11-01T01:30:00.456-05:00",
    ],
    [
      "Kathmandu fractional offset",
      "2026-02-10T09:00:00.123+05:45",
      "2026-02-10T09:30:00.456+05:45",
    ],
    ["Chatham fractional offset", "2026-02-10T09:00:00.123+13:45", "2026-02-10T09:30:00.456+13:45"],
  ])("reads uncommitted data and exact milliseconds: %s", async (_label, start, end) => {
    const startsAt = new Date(start).toISOString();
    const endsAt = new Date(end).toISOString();
    const url = await getWorkerDatabaseUrl(inject);

    await withPool(url, async (pool, client) => {
      await migrate({ executor: fromPg(client), migrations, schema });

      try {
        const rootQuery = vi.fn(async (): Promise<never> => {
          throw new Error("Unexpected root query");
        });
        const rootTransaction = vi.fn(async (): Promise<never> => {
          throw new Error("Unexpected root transaction");
        });
        const adapter = postgresAdapter(
          { query: rootQuery, transaction: rootTransaction },
          { schema },
        );
        const resolveRoot = vi.fn(() => adapter.read);
        const reads = createReads(
          resolveRoot,
          adapter.read,
          createTransactionExecutor<NativeTransaction>,
        );

        await drizzle(pool).transaction(async (tx) => {
          for (const tenantId of ["tenant-a", "tenant-b"]) {
            await writeConfiguration(tx, tenantId, startsAt);
            expect(
              await adapter.execute(bookingCommand(tenantId, startsAt, endsAt), {
                transaction: createTransactionExecutor(tx),
              }),
            ).toMatchObject({ ok: true });
          }

          for (const tenantId of ["tenant-a", "tenant-b"]) {
            expectVisible(
              await readAll(reads, tenantId, startsAt, endsAt, { transaction: tx }),
              tenantId,
              startsAt,
              endsAt,
            );
          }

          expect(
            await readAll(reads, "absent-tenant", startsAt, endsAt, { transaction: tx }),
          ).toEqual(emptyReads);

          await withClient(url, async (observer) => {
            const independent = postgresAdapter(
              {
                query: async <R>(text: string, parameters: readonly unknown[]) => {
                  const result = await observer.query(text, [...parameters]);
                  return { rows: result.rows as R[] };
                },
              },
              { schema },
            );

            for (const tenantId of ["tenant-a", "tenant-b"]) {
              expect(await readAll(independent.read, tenantId, startsAt, endsAt)).toEqual(
                emptyReads,
              );
            }
          });
        });

        expect(resolveRoot).not.toHaveBeenCalled();
        expect(rootQuery).not.toHaveBeenCalled();
        expect(rootTransaction).not.toHaveBeenCalled();
      } finally {
        await client.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    });
  });
});
