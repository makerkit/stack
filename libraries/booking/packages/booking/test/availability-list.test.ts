import { readdirSync, readFileSync } from "node:fs";
import { fromEpochMs, MAX_BOOKING_DURATION_MINUTES } from "@makerkit/booking-core";
import type { Booking, GenerateSlotsInput, Slot } from "@makerkit/booking-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import type { BookingConfig } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { MemoryTransaction } from "../src/memory.ts";
import type { ListAvailabilityInput } from "../src/namespaces/availability.ts";

const now = "2026-11-17T00:00:00.000Z";
const range = { from: "2026-11-20T09:05:00Z", to: "2026-11-20T10:00:00Z" };
const engineInput: GenerateSlotsInput = {
  schedule: {
    timeZone: "UTC",
    rules: [{ weekday: 5, start: "09:00", end: "11:00" }],
    overrides: [],
  },
  bookingType: {
    durationMinutes: 30,
    slotIntervalMinutes: 30,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 0,
    minNoticeMinutes: 0,
    bookingWindow: { kind: "rolling", days: 365 },
  },
  resourceIds: ["resource"],
  blocked: [],
  now,
  range,
};

async function setup(
  input = engineInput,
  config: Partial<Omit<BookingConfig<MemoryTransaction>, "adapter" | "clock">> = {},
  tenantId = "default",
) {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(input.now));
  const client = createBooking({ adapter, clock: { now: clock }, ...config }).forTenant(tenantId);
  const resourceId = input.resourceIds[0]!;
  await client.resources.create({ id: resourceId, kind: "person", name: "Host" });
  await client.schedules.create({
    ...input.schedule,
    resourceId,
    isDefault: true,
    name: "Hours",
  });
  const bookingType = await client.bookingTypes.create({
    ...input.bookingType,
    id: "type",
    name: "Visit",
    assignments: [{ resourceId }],
  });

  for (const [index, blocked] of input.blocked.entries()) {
    const startsAt = fromEpochMs(blocked.startMs);
    const endsAt = fromEpochMs(blocked.endMs);
    const booking: Booking = {
      id: `booking-${index}`,
      tenantId: client.tenantId,
      bookingTypeId: bookingType.id,
      startsAt,
      endsAt,
      status: "confirmed",
      allocations: [
        { resourceId, startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt },
      ],
      attendees: [],
      metadata: {},
      version: 1,
      cancellation: null,
      createdAt: now,
      updatedAt: now,
    };
    const result = await adapter.execute({
      type: "booking.create",
      tenantId: client.tenantId,
      booking,
      event: {
        id: `event-${index}`,
        tenantId: client.tenantId,
        bookingId: booking.id,
        type: "created",
        at: now,
        payload: { v: 1 },
      },
      idempotency: null,
    });
    expect(result.ok).toBe(true);
  }

  clock.mockClear();
  return { client, adapter, clock, bookingType };
}

type Golden = {
  operation: string;
  provenance: string[];
  input: GenerateSlotsInput;
  expected: { slots: Slot[] };
};

function loadGenerationFixtures() {
  const directory = new URL("../../core/test/fixtures/slots/", import.meta.url);
  const fixtures: { name: string; fixture: Golden }[] = [];
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith(".json")) {
      continue;
    }

    const fixture = JSON.parse(readFileSync(new URL(name, directory), "utf8")) as Golden;
    // Services currently have no external calendar input. Stored conflicts are exercised below.
    if (fixture.operation === "generate" && (fixture.input.externalBusy?.length ?? 0) === 0) {
      fixtures.push({ name: `${name}: ${fixture.provenance.join("/")}`, fixture });
    }
  }

  return fixtures;
}

afterEach(() => vi.restoreAllMocks());

describe("US012 instant-range availability (ADR-0006/0013/0017/0021, S1/I6/R5)", () => {
  it.each(loadGenerationFixtures())(
    "matches committed engine oracle $name through memory",
    async ({ fixture }) => {
      const { client, clock } = await setup(fixture.input);
      const result = await client.availability.list({
        bookingTypeId: "type",
        range: fixture.input.range,
      });
      expect(result).toEqual(fixture.expected);
      expect(clock).toHaveBeenCalledTimes(1);
    },
  );

  it("normalizes Date/offset inputs and keeps the source grid and half-open start range (C24/D1)", async () => {
    const { client, adapter, clock } = await setup();
    const findBlocking = vi.spyOn(adapter.read.bookings, "findBlocking");
    const result = await client.availability.list({
      bookingTypeId: "type",
      resourceId: "resource",
      durationMinutes: 30,
      range: { from: new Date(range.from), to: "2026-11-20T11:00:00+01:00" },
    });
    expect(result).toEqual({
      slots: [
        {
          startsAt: "2026-11-20T09:30:00.000Z",
          endsAt: "2026-11-20T10:00:00.000Z",
          resourceIds: ["resource"],
        },
      ],
    });
    expect(findBlocking).toHaveBeenCalledWith(
      {
        tenantId: "default",
        maxPerResource: 100_000,
        resourceIds: ["resource"],
        range: { startMs: Date.parse(range.from), endMs: Date.parse(range.to) + 30 * 60_000 },
      },
      undefined,
    );
    expect(clock).toHaveBeenCalledTimes(1);
  });

  it("uses the injected clock for inclusive notice and rolling-window filtering (C32–C34/D6)", async () => {
    const { client, clock } = await setup();
    clock.mockReturnValue(new Date("2026-11-20T09:30:00Z"));
    expect(
      (
        await client.availability.list({
          bookingTypeId: "type",
          range: { from: "2026-11-20T09:00:00Z", to: range.to },
        })
      ).slots,
    ).toHaveLength(1);
    clock.mockReturnValue(new Date("2026-11-21T00:00:00Z"));
    expect(await client.availability.list({ bookingTypeId: "type", range })).toEqual({ slots: [] });
  });

  it("uses tenant scope without accepting caller tenant fields", async () => {
    const { client } = await setup(engineInput, {}, "tenant-a");
    expect((await client.availability.list({ bookingTypeId: "type", range })).slots).toHaveLength(
      1,
    );
    await expect(
      client.forTenant("tenant-b").availability.list({ bookingTypeId: "type", range }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const malicious = { bookingTypeId: "type", range, tenantId: "tenant-a" };
    await expect(client.forTenant("tenant-b").availability.list(malicious)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("forwards joined transaction handles through every read and sees uncommitted configuration", async () => {
    const { client, adapter } = await setup();
    const reads = [
      vi.spyOn(adapter.read.bookingTypes, "get"),
      vi.spyOn(adapter.read.resources, "get"),
      vi.spyOn(adapter.read.schedules, "get"),
      vi.spyOn(adapter.read.bookings, "findBlocking"),
    ];
    await adapter.transaction!(async (transaction) => {
      await client.bookingTypes.update({ id: "type", minNoticeMinutes: 0 }, { transaction });
      for (const read of reads) read.mockClear();
      expect(
        (await client.availability.list({ bookingTypeId: "type", range }, { transaction })).slots,
      ).toHaveLength(1);
      for (const read of reads) expect(read.mock.calls[0]?.[1]?.transaction).toBe(transaction);
    });
  });

  it.each([
    [null, "invalid_input", []],
    [{ bookingTypeId: "type" }, "invalid_input", ["range"]],
    [{ bookingTypeId: "type", range, dates: {} }, "invalid_input", ["range"]],
    [{ bookingTypeId: "type", range: null }, "invalid_input", ["range"]],
    [
      { bookingTypeId: "type", range: { from: "bad", to: range.to } },
      "invalid_instant",
      ["range", "from"],
    ],
    [
      { bookingTypeId: "type", range: { from: range.from, to: "bad" } },
      "invalid_instant",
      ["range", "to"],
    ],
    [
      { bookingTypeId: "type", range: { from: range.to, to: range.to } },
      "empty_interval",
      ["range"],
    ],
    [
      { bookingTypeId: "type", range: { from: range.to, to: range.from } },
      "invalid_interval",
      ["range"],
    ],
    [{ bookingTypeId: "type", range, durationMinutes: 0 }, "invalid_field", ["durationMinutes"]],
    [
      { bookingTypeId: "type", range, durationMinutes: 15 },
      "duration_mismatch",
      ["durationMinutes"],
    ],
    [
      { bookingTypeId: "type", range, durationMinutes: MAX_BOOKING_DURATION_MINUTES + 1 },
      "out_of_range",
      ["durationMinutes"],
    ],
  ])("rejects malformed or mismatched input %#", async (input, reason, path) => {
    const { client } = await setup();
    await expect(client.availability.list(input as ListAvailabilityInput)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason, path },
    });
  });

  it("enforces the elapsed range cap before adapter reads, accepting its exact boundary", async () => {
    const { client, adapter } = await setup(engineInput, { limits: { maxRangeDays: 1 } });
    const read = vi.spyOn(adapter.read.bookingTypes, "get");
    await expect(
      client.availability.list({
        bookingTypeId: "type",
        range: { from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00.001Z" },
      }),
    ).rejects.toMatchObject({ details: { reason: "range_too_large", path: ["range"] } });
    expect(read).not.toHaveBeenCalled();
    expect(
      (
        await client.availability.list({
          bookingTypeId: "type",
          range: { from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" },
        })
      ).slots,
    ).toHaveLength(4);
  });

  it("passes configured range limits above the engine default", async () => {
    const { client } = await setup(engineInput, { limits: { maxRangeDays: 63 } });
    await expect(
      client.availability.list({
        bookingTypeId: "type",
        range: { from: "2026-11-20T00:00:00Z", to: "2027-01-22T00:00:00Z" },
      }),
    ).resolves.toHaveProperty("slots");
  });

  it("preserves candidate-budget exhaustion instead of returning partial slots", async () => {
    const { client } = await setup({
      ...engineInput,
      schedule: {
        timeZone: "UTC",
        rules: [],
        overrides: [
          {
            date: "2026-11-20",
            intervals: Array.from({ length: 1000 }, () => ({ start: "00:00", end: "24:00" })),
          },
        ],
      },
      bookingType: { ...engineInput.bookingType, durationMinutes: 1, slotIntervalMinutes: 1 },
    });
    await expect(
      client.availability.list({
        bookingTypeId: "type",
        range: { from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" },
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "candidates_too_large" },
    });
  });

  it("enforces the duration cap on adapter-supplied configuration before reading conflicts", async () => {
    const { client, adapter, bookingType } = await setup();
    vi.spyOn(adapter.read.bookingTypes, "get").mockResolvedValue({
      ...bookingType,
      durationMinutes: MAX_BOOKING_DURATION_MINUTES + 1,
    });
    const read = vi.spyOn(adapter.read.bookings, "findBlocking");
    await expect(client.availability.list({ bookingTypeId: "type", range })).rejects.toMatchObject({
      details: { reason: "out_of_range", path: ["durationMinutes"] },
    });
    expect(read).not.toHaveBeenCalled();
  });
});
