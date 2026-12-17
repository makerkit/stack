import { BookingError } from "@makerkit/booking-core";
import type { CreateBookingTypeInput } from "../src/namespaces/booking-types.ts";
import type { JsonObject } from "@makerkit/booking-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { validateBookingMetadata, validateMetadata } from "../src/internal/metadata.ts";
import { bookingIdFromCommandResult } from "../src/internal/command-result.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { MemoryTransaction } from "../src/memory.ts";

const now = "2031-01-01T00:00:00.000Z";
const startsAt = "2031-01-03T09:00:00.000Z";
const interval = { start: "09:00", end: "17:00" };
const scheduleInput = {
  name: "Hours",
  timeZone: "UTC",
  rules: [{ weekday: 5 as const, ...interval }],
};
const typeInput: CreateBookingTypeInput & { id: string } = {
  id: "type",
  name: "Visit",
  durationMinutes: 30,
  assignments: [{ resourceId: "resource" }],
};
const candidate = { bookingTypeId: "type", startsAt };

async function setup() {
  const adapter = memoryAdapter();
  let nextId = 0;
  const client = createBooking({
    adapter,
    clock: { now: () => new Date(now) },
    generateId: (prefix) => `${prefix}_${++nextId}`,
  }).forTenant("default");
  await client.resources.create({ id: "resource", kind: "room", name: "Room" });
  const schedule = await client.schedules.create({
    ...scheduleInput,
    resourceId: "resource",
    isDefault: true,
  });
  await client.bookingTypes.create(typeInput);

  return { adapter, client, schedule };
}

function nestedMetadata(depth: number): JsonObject {
  let value: JsonObject = {};
  for (let index = 1; index < depth; index += 1) {
    value = { a: value };
  }

  return value;
}

const invalidBudget = {
  code: "VALIDATION_FAILED",
  details: { reason: "expansion_too_large", path: ["overrides"] },
};

describe("review 3 services (DEC013, ADR-0006/0017/0020)", () => {
  it("RR6: setOverrides sends the operation instant", async () => {
    const { adapter, client, schedule } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await client.schedules.setOverrides({ id: schedule.id, overrides: [] });
    expect(execute.mock.calls[0]?.[0]).toMatchObject({ updatedAt: now });
  });

  it("AB2: accepts depth 64 and rejects depth 65 with a bounded path", () => {
    expect(() => validateMetadata(nestedMetadata(64))).not.toThrow();
    expect(() => validateMetadata(nestedMetadata(65))).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: {
          reason: "metadata_too_deep",
          value: "object",
          path: ["metadata", ...Array<string>(31).fill("a")],
        },
      }),
    );
  });

  it("AB2: rejects 240 KB / depth 40k before lookup in under 100 ms", async () => {
    const { adapter, client } = await setup();
    const lookup = vi.spyOn(adapter.read.bookingTypes, "get");
    const metadata = nestedMetadata(40_000);
    const started = performance.now();
    let caught: unknown;
    try {
      await client.bookings.create({ ...candidate, metadata });
    } catch (error) {
      caught = error;
    }
    const elapsed = performance.now() - started;
    expect(caught).toMatchObject({ details: { reason: "metadata_too_deep" } });
    expect(lookup).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(100);
  });

  it("AB2: metadata without a schema reuses its one detached validated copy", async () => {
    const original = { nested: { value: 1 } };
    const result = await validateBookingMetadata(original);
    expect(result.input).not.toBe(original);
    expect(result.input.nested).not.toBe(original.nested);
    expect(result.output).toBe(result.input);
  });

  it.each(["create", "update"] as const)(
    "AV1: %s rejects rolling days above 3660",
    async (method) => {
      const { adapter, client } = await setup();
      const execute = vi.spyOn(adapter, "execute");
      await expect(
        client.bookingTypes[method]({
          ...typeInput,
          bookingWindow: { kind: "rolling", days: 3661 },
        }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", value: "3661", path: ["bookingWindow", "days"] },
      });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it("AV2: create counts rules plus override intervals", async () => {
    const { adapter, client } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.schedules.create({
        ...scheduleInput,
        overrides: [
          { date: "2031-01-02", intervals: Array.from({ length: 100_000 }, () => interval) },
        ],
      }),
    ).rejects.toMatchObject(invalidBudget);
    expect(execute).not.toHaveBeenCalled();
  });

  it("AV2: update counts retained overrides", async () => {
    const { adapter, client, schedule } = await setup();
    vi.spyOn(adapter.read.schedules, "get").mockResolvedValue({
      ...schedule,
      overrides: [
        { date: "2031-01-02", intervals: Array.from({ length: 100_000 }, () => interval) },
      ],
    });
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.schedules.update({ id: schedule.id, name: "Updated" }),
    ).rejects.toMatchObject(invalidBudget);
    expect(execute).not.toHaveBeenCalled();
  });

  it("AV2: setOverrides counts retained dates and weekly rules", async () => {
    const { adapter, client, schedule } = await setup();
    vi.spyOn(adapter.read.schedules, "get").mockResolvedValue({
      ...schedule,
      overrides: [
        { date: "2031-01-02", intervals: Array.from({ length: 99_999 }, () => interval) },
      ],
    });
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.schedules.setOverrides({
        id: schedule.id,
        overrides: [{ date: "2031-01-03", intervals: [interval] }],
      }),
    ).rejects.toMatchObject(invalidBudget);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["check", "create", "reschedule"] as const)(
    "AV3: %s buffered overflow points to startsAt",
    async (method) => {
      const { client } = await setup();
      const booking = await client.bookings.create(candidate);
      const overflow = { ...candidate, startsAt: "9999-12-31T23:59:00.000Z" };
      let operation;
      if (method === "check") {
        operation = client.availability.check(overflow);
      } else if (method === "create") {
        operation = client.bookings.create(overflow);
      } else {
        operation = client.bookings.reschedule({ id: booking.id, startsAt: overflow.startsAt });
      }
      await expect(operation).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", path: ["startsAt"] },
      });
    },
  );

  it.each(["closed", "foreign", "null"] as const)(
    "RR8: %s handle is rejected before callback",
    async (kind) => {
      const { adapter, client } = await setup();
      let handle: MemoryTransaction | null = null;
      const owner = kind === "foreign" ? memoryAdapter() : adapter;
      await owner.transaction!(async (transaction) => {
        handle = transaction;
        if (kind === "foreign") {
          const callback = vi.fn(async () => "side effect");
          await expect(client.transaction(callback, { transaction: handle })).rejects.toMatchObject(
            { details: { reason: "invalid_transaction" } },
          );
          expect(callback).not.toHaveBeenCalled();
        }
      });
      if (kind === "foreign") return;

      const callback = vi.fn(async () => "side effect");
      await expect(
        client.transaction(callback, {
          transaction: (kind === "null" ? null : handle) as unknown as MemoryTransaction,
        }),
      ).rejects.toMatchObject({ details: { reason: "invalid_transaction" } });
      expect(callback).not.toHaveBeenCalled();
    },
  );

  it("RR4: preserves codec idempotency_clock_skew caller errors", async () => {
    const { adapter, client } = await setup();
    const error = new BookingError("VALIDATION_FAILED", "Clock lag", {
      details: { reason: "idempotency_clock_skew", value: "command.idempotency.expiresAt" },
    });
    vi.spyOn(adapter, "execute").mockRejectedValue(error);
    await expect(client.bookings.create({ ...candidate, idempotencyKey: "key" })).rejects.toBe(
      error,
    );
  });

  it("RR10: command conflict details match preflight conflict details", async () => {
    const { adapter, client } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValueOnce({ ok: false, reason: "conflict" });
    let commandError: unknown;
    try {
      await client.bookings.create(candidate);
    } catch (error) {
      commandError = error;
    }
    await client.bookings.create(candidate);
    await expect(client.bookings.create(candidate)).rejects.toMatchObject({
      code: "SLOT_UNAVAILABLE",
      details: { reason: "blocked_range_overlap", value: startsAt },
    });
    expect(commandError).toMatchObject({
      code: "SLOT_UNAVAILABLE",
      details: { reason: "blocked_range_overlap", value: startsAt },
    });
  });

  it("RR11: duration diagnostics always describe values as strings", async () => {
    const { client } = await setup();
    await expect(
      client.bookingTypes.update({ id: "type", durationMinutes: 527_041 }),
    ).rejects.toMatchObject({ details: { value: "527041" } });
  });

  it("RR4: maps a growable idempotency_clock_skew failure reason", () => {
    expect(() =>
      bookingIdFromCommandResult({ ok: false, reason: "idempotency_clock_skew" }),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason: "idempotency_clock_skew" }),
      }),
    );
  });
});
