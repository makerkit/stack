import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { resolveDateRange } from "@makerkit/booking-core";
import { createBooking, type SchedulingPolicy } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";
import { assertProperty, zone } from "./helpers/property-config.ts";

const now = "2026-01-01T00:00:00.000Z";
const dates = ["2026-03-08", "2026-04-05", "2026-09-27", "2026-10-25", "2026-11-01"];
const scenario = fc.record({
  timeZone: zone,
  date: fc.constantFrom(...dates),
  durationMinutes: fc.constantFrom(15, 30, 45, 60),
  slotIntervalMinutes: fc.constantFrom(15, 20, 30),
  bufferBeforeMinutes: fc.integer({ min: 0, max: 30 }),
  bufferAfterMinutes: fc.integer({ min: 0, max: 30 }),
  gapMinutes: fc.integer({ min: 0, max: 45 }),
  closedInterval: fc.boolean(),
  minNoticeMinutes: fc.constantFrom(0, 500_000),
  closed: fc.boolean(),
  occupied: fc.boolean(),
  candidateMinute: fc.integer({ min: 0, max: 1500 }),
});
type Scenario = typeof scenario extends fc.Arbitrary<infer Value> ? Value : never;

async function fixture(input: Scenario) {
  let sequence = 0;
  const clock = { now: () => new Date(now) };
  const client = createBooking({
    adapter: memoryAdapter({ clock }),
    clock,
    generateId: (prefix) => `${prefix}_${++sequence}`,
  }).forTenant("default");
  await client.resources.create({ id: "host", kind: "person", name: "Host" });
  await client.schedules.create({
    resourceId: "host",
    isDefault: true,
    name: "Hours",
    timeZone: input.timeZone,
    rules: [],
    overrides: [
      {
        date: input.date,
        intervals: input.closed
          ? []
          : [
              { start: "00:00", end: "04:00" },
              { start: "01:10", end: "03:40" },
            ],
      },
    ],
  });
  await client.bookingTypes.create({
    id: "visit",
    name: "Visit",
    durationMinutes: input.durationMinutes,
    slotIntervalMinutes: input.slotIntervalMinutes,
    bufferBeforeMinutes: input.bufferBeforeMinutes,
    bufferAfterMinutes: input.bufferAfterMinutes,
    minNoticeMinutes: input.minNoticeMinutes,
    assignments: [{ resourceId: "host" }],
  });
  const { range } = resolveDateRange({
    from: input.date,
    to: input.date,
    timeZone: input.timeZone,
  });
  if (input.closedInterval) {
    const start = Date.parse(range.from) + 2 * 3600_000;
    await client.staff().blocks.create({
      resourceId: "host",
      startsAt: new Date(start),
      endsAt: new Date(start + 3600_000),
    });
  }
  let occupiedStartsAt: string | undefined;
  if (input.occupied) {
    const { slots } = await client.availability.list({ bookingTypeId: "visit", range });
    if (slots[0]) {
      occupiedStartsAt = slots[0].startsAt;
      await client.bookings.create({ bookingTypeId: "visit", startsAt: slots[0].startsAt });
      // Historical blocked bounds remain authoritative after configuration changes (I3/I6).
      await client.bookingTypes.update({
        id: "visit",
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
      });
    }
  }
  return { client, range, occupiedStartsAt };
}

function perCallPolicy(input: Scenario): SchedulingPolicy {
  return {
    durationMinutes: input.durationMinutes + 5,
    gapMinutes: input.gapMinutes,
    schedule: {
      timeZone: input.timeZone,
      rules: [],
      overrides: [{ date: input.date, intervals: [{ start: "01:05", end: "03:55" }] }],
    },
  };
}

async function assertCandidate(
  input: Scenario,
  startsAt: string,
  options?: { policy: SchedulingPolicy },
) {
  // Each candidate starts from the same configuration, allocations and clock. A successful
  // create must never remove availability from the next candidate's initial state.
  const { client, range } = await fixture(input);
  const scope: Pick<ReturnType<typeof client.staff>, "availability" | "bookings"> = options
    ? client.staff()
    : client;
  const { slots } = await scope.availability.list({ bookingTypeId: "visit", range }, options);
  const listed = slots.some((slot) => slot.startsAt === startsAt);
  const { slots: narrowSlots } = await scope.availability.list(
    {
      bookingTypeId: "visit",
      range: {
        from: startsAt,
        to: new Date(Date.parse(startsAt) + 1).toISOString(),
      },
    },
    options,
  );
  expect(narrowSlots.some((slot) => slot.startsAt === startsAt)).toBe(listed);
  const candidate = { bookingTypeId: "visit", startsAt };
  const checked = await scope.availability.check(candidate, options);
  expect(checked.available).toBe(listed);

  if (listed) {
    const booking = await scope.bookings.create(candidate, options);
    expect(booking.startsAt).toBe(startsAt);
    expect(booking.endsAt).toBe(narrowSlots[0]?.endsAt);
    expect(checked.reason).toBeNull();
  } else {
    await expect(scope.bookings.create(candidate, options)).rejects.toMatchObject({
      code: checked.reason,
    });
    expect(checked.reason).not.toBeNull();
  }
}

describe("US021 service S1/I7 (ADR-0005/0006/0012/0013)", () => {
  it.each(["stored", "per-call"])(
    "list ⇔ check ⇔ create under %s rules, including DST, overrides and stored buffers",
    async (source) => {
      await assertProperty(
        fc.asyncProperty(scenario, async (input) => {
          const { client, range, occupiedStartsAt } = await fixture(input);
          const options = source === "stored" ? undefined : { policy: perCallPolicy(input) };
          const scope: Pick<ReturnType<typeof client.staff>, "availability" | "bookings"> = options
            ? client.staff()
            : client;
          const { slots } = await scope.availability.list(
            { bookingTypeId: "visit", range },
            options,
          );
          const candidateMs = Date.parse(range.from) + input.candidateMinute * 60_000;
          // Keep arbitrary starts inside the queried half-open interval required by S1.
          const boundedMs = Math.min(candidateMs, Date.parse(range.to) - 1);
          const candidates = new Set([new Date(boundedMs).toISOString()]);
          if (occupiedStartsAt) candidates.add(occupiedStartsAt);
          if (slots[0]) candidates.add(slots[0].startsAt);
          if (slots.at(-1)) candidates.add(slots.at(-1)!.startsAt);
          for (const startsAt of candidates) await assertCandidate(input, startsAt, options);
        }),
      );
    },
    180_000,
  );
});
