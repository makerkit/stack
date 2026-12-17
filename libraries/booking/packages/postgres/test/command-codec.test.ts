import type { BookingCommand } from "@makerkit/booking/adapter";
import { BookingError } from "@makerkit/booking";
import { COMMAND_FAILURE_REASONS } from "@makerkit/booking/adapter";
import { describe, expect, it } from "vite-plus/test";
import { decodeCommandResult, encodeCommand } from "../src/internal/command-codec.ts";

// ADR-0015; DEC007/DEC016/DEC023.
describe("command protocol v1", () => {
  it.each([false, true])("bounds metadata diagnostic paths (too deep=%s)", (tooDeep) => {
    const key = "x".repeat(100_000);
    let metadata: Record<string, unknown> = { [key]: "\u0000" };
    if (tooDeep) {
      metadata = {};
      for (let index = 0; index < 65; index++) metadata = { [key]: metadata };
    }
    const command = {
      type: "resource.upsert",
      tenantId: "t",
      resource: { metadata },
    } as BookingCommand;
    try {
      encodeCommand(command);
      expect.fail("must reject invalid metadata");
    } catch (error) {
      expect(error).toBeInstanceOf(BookingError);
      const details = (error as BookingError).details!;
      expect(details.reason).toBe(tooDeep ? "metadata_too_deep" : "invalid_text");
      expect((details.value as string).length).toBeLessThanOrEqual(1024);
      expect(details.value as string).toMatch(/^command\.resource\.metadata\./);
      if (tooDeep) {
        expect(details.path).toHaveLength(32);
        expect((details.path as string[]).every((segment) => segment.length <= 64)).toBe(true);
      }
      expect(JSON.stringify(details).length).toBeLessThan(4096);
    }
  });
  it("encodes commands, preserving nested data and explicit nulls", () => {
    const commands: BookingCommand[] = [
      { type: "idempotency.purgeExpired", tenantId: "tenant", before: "2026-02-10T09:00:00.000Z" },
      {
        type: "schedule.setOverrides",
        updatedAt: "2030-02-01T00:00:00.123Z",
        tenantId: "tenant",
        scheduleId: "schedule",
        overrides: [{ date: "2026-02-10", intervals: [] }],
      },
      {
        type: "booking.setStatus",
        tenantId: "tenant",
        idempotency: null,
        bookingId: "booking",
        expectedVersion: 1,
        status: "cancelled",
        blocking: false,
        cancellation: { at: "2026-02-10T09:00:00.000Z", reason: null },
        event: {
          id: "event",
          tenantId: "tenant",
          bookingId: "booking",
          type: "cancelled",
          at: "2026-02-10T09:00:00.000Z",
          payload: { v: 1, nested: [null, "雪", true] },
        },
      },
    ];
    for (const command of commands) {
      const before = structuredClone(command);
      expect(JSON.parse(encodeCommand(command))).toEqual({ v: 1, ...command });
      expect(command).toEqual(before);
    }
  });

  it("owns the version even when an untyped caller supplies v", () => {
    const command = {
      type: "idempotency.purgeExpired",
      tenantId: "tenant",
      before: "2026-02-10T09:00:00.000Z",
      v: 99,
    } as const;
    expect(JSON.parse(encodeCommand(command)).v).toBe(1);
  });

  describe("limits with a time zone", () => {
    const stamp = "2030-01-01T00:00:00.000Z";
    const upsert = (bookingLimits: object) =>
      ({
        type: "bookingType.upsert",
        tenantId: "tenant",
        bookingType: { createdAt: stamp, updatedAt: stamp, archivedAt: null, bookingLimits },
      }) as unknown as BookingCommand;
    const move = (limitPeriods: unknown) =>
      ({
        type: "booking.reschedule",
        tenantId: "tenant",
        idempotency: null,
        bookingId: "booking",
        expectedVersion: 1,
        startsAt: "2030-01-07T09:00:00.000Z",
        endsAt: "2030-01-07T09:30:00.000Z",
        allocations: [],
        limitPeriods,
        event: {
          id: "e",
          tenantId: "tenant",
          bookingId: "booking",
          type: "rescheduled",
          at: stamp,
          payload: {},
        },
      }) as unknown as BookingCommand;
    const day = {
      unit: "day",
      startsAt: "2030-01-07T00:00:00-05:00",
      endsAt: "2030-01-08T05:00:00Z",
    };

    // An older database has no limit time zone and would count these in UTC periods.
    it("sends a stored zone and the periods of a booking as version 12", () => {
      const zoned = JSON.parse(encodeCommand(upsert({ perDay: 1, timeZone: "America/New_York" })));
      expect(zoned.v).toBe(12);
      expect(JSON.parse(encodeCommand(upsert({ perDay: 1 }))).v).toBe(4);

      const moved = JSON.parse(
        encodeCommand(move({ timeZone: "America/New_York", periods: [day] })),
      );
      expect(moved.v).toBe(12);
      expect(moved.limitPeriods).toEqual({
        timeZone: "America/New_York",
        periods: [
          { unit: "day", startsAt: "2030-01-07T05:00:00.000Z", endsAt: "2030-01-08T05:00:00.000Z" },
        ],
      });
    });

    it.each([
      [
        "command.bookingType.bookingLimits.timeZone",
        upsert({ perDay: 1, timeZone: "Mars/Olympus" }),
      ],
      ["command.limitPeriods.timeZone", move({ timeZone: "Mars/Olympus", periods: [day] })],
      [
        "command.limitPeriods.periods[0].endsAt",
        move({ timeZone: "UTC", periods: [{ ...day, endsAt: "tomorrow" }] }),
      ],
    ])("names the invalid field %s", (value, command) => {
      expect(() => encodeCommand(command)).toThrowError(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: expect.objectContaining({ value }),
        }),
      );
    });

    it("sanitizes malformed periods", () => {
      expect(() => encodeCommand(move({ timeZone: "UTC", periods: "all" }))).toThrowError(
        expect.objectContaining({
          code: "ADAPTER_ERROR",
          details: { reason: "command_invalid", value: "command" },
        }),
      );
    });
  });

  it.each([null, undefined, { type: "future.command" }, { type: "booking.create", cyclic: 1n }])(
    "sanitizes encoding failures %#",
    (command) => {
      expect(() => encodeCommand(command as BookingCommand)).toThrowError(
        expect.objectContaining({
          code: "ADAPTER_ERROR",
          details: { reason: "command_invalid", value: "command" },
        }),
      );
    },
  );

  it.each([
    { ok: true, replayed: false, bookingId: "booking", affected: 1 },
    { ok: true, replayed: true, bookingId: "booking", affected: 0 },
    { ok: true, replayed: false, bookingId: null, affected: Number.MAX_SAFE_INTEGER },
    ...COMMAND_FAILURE_REASONS.map((reason) => ({ ok: false, reason })),
  ])("decodes exactly the current result %#", (result) => {
    expect(decodeCommandResult(result)).toEqual(result);
  });

  const success = { ok: true, replayed: false, bookingId: null, affected: 1 };
  it.each([
    null,
    undefined,
    [],
    "{}",
    1,
    {},
    { ok: 1 },
    { ok: false },
    { ok: false, reason: "future_reason" },
    { ok: false, reason: "conflict", secret: "must not leak" },
    { ...success, affected: -1 },
    { ...success, affected: 0.5 },
    { ...success, affected: Number.MAX_SAFE_INTEGER + 1 },
    { ...success, affected: NaN },
    { ...success, affected: Infinity },
    { ...success, affected: "1" },
    { ...success, affected: undefined },
    { ...success, bookingId: 1 },
    { ...success, bookingId: undefined },
    { ...success, replayed: 0 },
    { ...success, replayed: undefined },
    { ...success, secret: "must not leak" },
    { ok: true, replayed: false, affected: 1 },
  ])("rejects malformed or future results %# without leaking their content", (result) => {
    expect(() => decodeCommandResult(result)).toThrowError(
      expect.objectContaining({
        code: "ADAPTER_ERROR",
        details: { reason: "command_result_invalid", value: "command" },
      }),
    );
  });
});
