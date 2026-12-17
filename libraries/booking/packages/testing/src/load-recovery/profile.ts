import { createBooking } from "@makerkit/booking";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import { expect } from "vite-plus/test";
import type { LoadRecoveryRuntime } from "./runtime.ts";

export const PROFILE_NOW = "2099-01-01T00:00:00.000Z";
const START = Date.parse("2099-01-02T09:00:00.000Z");

export function profileInstant(minutes: number): string {
  return new Date(START + minutes * 60_000).toISOString();
}

/** Fixed dates and a default schedule for each tenant's resource. */
export async function seedProfile<Tx>(adapter: BookingAdapter<Tx>, tenantId: string) {
  const client = createBooking({
    adapter,
    clock: { now: () => new Date(PROFILE_NOW) },
  }).forTenant(tenantId);
  const resource = await client.resources.create({ kind: "person", name: "Host" });
  await client.schedules.create({
    resourceId: resource.id,
    name: "Hours",
    timeZone: "UTC",
    isDefault: true,
    rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
      weekday,
      start: "00:00",
      end: "24:00",
    })),
  });
  const bookingType = await client.bookingTypes.create({
    name: "Visit",
    durationMinutes: 30,
    slotIntervalMinutes: 15,
    assignments: [{ resourceId: resource.id }],
  });
  return { client, bookingTypeId: bookingType.id };
}

function setting(name: string, fallback: number, maximum: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new Error(`${name} must be an integer from 1 to ${maximum}`);
  }
  return parsed;
}

export function profileSettings() {
  return {
    groups: setting("BOOKING_LOAD_GROUPS", 20, 1_000),
    concurrency: setting("BOOKING_LOAD_CONCURRENCY", 16, 128),
    connections: setting("BOOKING_LOAD_POOL_SIZE", 4, 32),
  };
}

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.ceil(sorted.length * fraction) - 1]! * 100) / 100;
}

/** A fixed 80% hot-resource / 20% independent-tenant mix, with correctness assertions. */
export async function runBookingLoad<Tx>(
  runtime: LoadRecoveryRuntime<Tx>,
  name: string,
): Promise<void> {
  const { groups, concurrency, connections } = profileSettings();
  const { adapter, pool, admin, schema } = runtime;
  const tenants = await Promise.all(
    ["hot", "cold-a", "cold-b"].map((id) => seedProfile(adapter, id)),
  );
  const jobs = Array.from({ length: groups * 10 }, (_, index) => {
    const tenant = tenants[index % 10 < 8 ? 0 : 1 + (index % 2)]!;
    return {
      client: tenant.client,
      request: {
        bookingTypeId: tenant.bookingTypeId,
        startsAt: profileInstant(Math.floor(index / 10) * 60),
        idempotencyKey: `load-${index}`,
      },
    };
  });
  const successes: { job: (typeof jobs)[number]; bookingId: string }[] = [];
  const errors: unknown[] = [];
  const latencies: number[] = [];
  let conflicts = 0;
  let next = 0;
  let peakWaiting = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]!;
        const start = performance.now();
        try {
          await job.client.availability.check(job.request);
          const booking = await job.client.bookings.create(job.request);
          successes.push({ job, bookingId: booking.id });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "SLOT_UNAVAILABLE")
            conflicts++;
          else errors.push(error);
        } finally {
          latencies.push(performance.now() - start);
          peakWaiting = Math.max(peakWaiting, pool.waitingCount);
        }
      }
    }),
  );
  const elapsedMs = performance.now() - started;
  expect(errors).toEqual([]);
  expect(successes).toHaveLength(groups * 3);
  expect(conflicts).toBe(groups * 7);

  // Exercise lifecycle writes after contention settles, then replay the original create.
  for (const { job, bookingId } of successes.slice(0, 12)) {
    const moved = new Date(Date.parse(job.request.startsAt) + 15 * 60_000).toISOString();
    await job.client.bookings.reschedule({ id: bookingId, startsAt: moved });
    await job.client.bookings.cancel({ id: bookingId });
    const replayed = await job.client.bookings.create(job.request);
    expect(replayed).toMatchObject({ id: bookingId, version: 3, status: "cancelled" });
    expect((await job.client.bookings.history({ id: bookingId })).events).toHaveLength(3);
  }
  const counts = await admin.query(`SELECT
    (SELECT count(*)::int FROM "${schema}".bookings) AS bookings,
    (SELECT count(*)::int FROM "${schema}".allocations) AS allocations,
    (SELECT count(*)::int FROM "${schema}".idempotency_keys) AS claims,
    (SELECT count(*)::int FROM "${schema}".booking_events) AS events`);
  expect(counts.rows).toEqual([
    {
      bookings: groups * 3,
      allocations: groups * 3,
      claims: groups * 3,
      events: groups * 3 + Math.min(groups * 3, 12) * 2,
    },
  ]);
  const overlaps = await admin.query(`SELECT count(*)::int AS n FROM "${schema}".allocations a
    JOIN "${schema}".allocations b ON a.tenant_id = b.tenant_id AND a.resource_id = b.resource_id
      AND a.id < b.id AND a.blocking AND b.blocking
      AND tstzrange(a.blocked_starts_at, a.blocked_ends_at, '[)') &&
          tstzrange(b.blocked_starts_at, b.blocked_ends_at, '[)')`);
  expect(overlaps.rows).toEqual([{ n: 0 }]);
  expect(pool.waitingCount).toBe(0);
  expect(pool.idleCount).toBe(pool.totalCount);
  console.info(
    JSON.stringify({
      profile: "booking-load",
      adapter: name,
      requests: jobs.length,
      connections,
      concurrency,
      successes: successes.length,
      conflicts,
      peakWaiting,
      requestsPerSecond: Math.round((jobs.length * 1_000) / elapsedMs),
      p50Ms: percentile(latencies, 0.5),
      p95Ms: percentile(latencies, 0.95),
      p99Ms: percentile(latencies, 0.99),
    }),
  );
}
