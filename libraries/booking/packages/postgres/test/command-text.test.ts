import type { BookingCommand } from "@makerkit/booking/adapter";
import { describe, expect, it } from "vite-plus/test";
import { encodeCommand } from "../src/internal/command-codec.ts";

function command(
  payload: Extract<BookingCommand, { type: "booking.setStatus" }>["event"]["payload"],
): BookingCommand {
  return {
    type: "booking.setStatus",
    tenantId: "a",
    bookingId: "b",
    expectedVersion: 1,
    idempotency: null,
    status: "cancelled",
    blocking: false,
    cancellation: null,
    event: {
      id: "e",
      tenantId: "a",
      bookingId: "b",
      type: "cancelled",
      at: "2026-02-10T09:00:00.000Z",
      payload,
    },
  };
}

describe("PC3: command text validation", () => {
  it.each(["a\u0000b", "\ud800", "\udfff", "\ud800x", "\udc00\ud800"])(
    "rejects invalid text nested in arrays: %j",
    (value) => {
      expect(() => encodeCommand(command({ nested: [value] }))).toThrowError(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: { reason: "invalid_text", value: "command.event.payload.nested[0]" },
        }),
      );
    },
  );

  it("rejects invalid object keys and top-level string values", () => {
    expect(() => encodeCommand(command({ ["bad\u0000key"]: "safe" }))).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_text", value: "command.event.payload" },
      }),
    );
    expect(() => encodeCommand({ ...command({}), tenantId: "\ud800" })).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_text", value: "command.tenantId" },
      }),
    );
  });

  it("preserves valid surrogate pairs, Unicode and shared references", () => {
    const shared = { text: "雪😀" };
    const value = command({ nested: [shared, shared] });
    expect(JSON.parse(encodeCommand(value))).toEqual({ v: 1, ...value });
  });

  it("sanitizes cycles as protocol failures", () => {
    const payload: Extract<BookingCommand, { type: "booking.setStatus" }>["event"]["payload"] = {};
    Object.assign(payload, { self: payload });
    expect(() => encodeCommand(command(payload))).toThrowError(
      expect.objectContaining({
        code: "ADAPTER_ERROR",
        details: { reason: "command_invalid", value: "command" },
      }),
    );
  });
});

function scheduleCommand(timeZone: string): BookingCommand {
  return {
    type: "schedule.upsert",
    tenantId: "a",
    schedule: {
      id: "s",
      tenantId: "a",
      resourceId: null,
      name: "Hours",
      timeZone,
      rules: [],
      overrides: [],
      createdAt: "2026-02-10T09:00:00.000Z",
      updatedAt: "2026-02-10T09:00:00.000Z",
    },
  };
}

describe("PC1: codec temporal validation", () => {
  it.each([
    ["Not/AZone", "invalid_time_zone"],
    ["+05:30", "offset_time_zone"],
    ["UTC+01:00", "offset_time_zone"],
    ["2020-01-01T00:00+05:30", "invalid_time_zone"],
  ])("rejects schedule zone %s before SQL", (zone, reason) => {
    expect(() => encodeCommand(scheduleCommand(zone!))).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason, value: "command.schedule.timeZone" },
      }),
    );
  });

  it.each(["US/Eastern", "EST", "GMT+0", "GMT-0", "Etc/GMT+5"])(
    "preserves readable zone %s without server tzdata",
    (zone) => {
      const value = scheduleCommand(zone);
      expect(JSON.parse(encodeCommand(value))).toEqual({ v: 1, ...value });
    },
  );

  it("rejects an event instant normalizing to year 10000 before SQL", () => {
    const value = command({});
    if (value.type !== "booking.setStatus") throw new Error("Expected status command");
    value.event.at = "9999-12-31T23:00:00-15:59";

    expect(() => encodeCommand(value)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", value: "command.event.at" },
      }),
    );
  });
});

function bookingCommand(): Extract<BookingCommand, { type: "booking.create" }> {
  const at = "2026-02-10T09:00:00.000Z";
  const end = "2026-02-10T09:30:00.000Z";
  return {
    type: "booking.create",
    tenantId: "a",
    idempotency: { scope: "s", key: "k", requestHash: "h", expiresAt: at },
    event: { id: "e", tenantId: "a", bookingId: "b", type: "created", at, payload: {} },
    booking: {
      id: "b",
      tenantId: "a",
      bookingTypeId: "bt",
      status: "cancelled",
      version: 1,
      startsAt: at,
      endsAt: end,
      createdAt: at,
      updatedAt: at,
      metadata: {},
      cancellation: { at, reason: null },
      allocations: [
        { resourceId: "r", startsAt: at, endsAt: end, blockedStartsAt: at, blockedEndsAt: end },
      ],
      attendees: [
        {
          name: "Guest",
          email: "guest@example.test",
          timeZone: "UTC",
          externalId: null,
          role: null,
          metadata: {},
        },
      ],
    },
  };
}

function replaceField(value: object, path: string, replacement: string): void {
  const parts = path.split(".");
  let target = value;
  for (const part of parts.slice(0, -1)) {
    target = Reflect.get(target, part) as object;
  }
  Reflect.set(target, parts.at(-1)!, replacement);
}

describe("PC1: stored domain time fields", () => {
  it.each(["Not/AZone", "+05:30", "2020-01-01T00:00+05:30"])(
    "rejects attendee zone %s before SQL",
    (zone) => {
      const value = bookingCommand();
      value.booking.attendees[0]!.timeZone = zone;
      expect(() => encodeCommand(value)).toThrowError(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: {
            reason: zone === "+05:30" ? "offset_time_zone" : "invalid_time_zone",
            value: "command.booking.attendees[0].timeZone",
          },
        }),
      );
    },
  );

  it.each([
    "booking.startsAt",
    "booking.endsAt",
    "booking.createdAt",
    "booking.updatedAt",
    "booking.cancellation.at",
    "booking.allocations.0.startsAt",
    "booking.allocations.0.endsAt",
    "booking.allocations.0.blockedStartsAt",
    "booking.allocations.0.blockedEndsAt",
    "event.at",
    "idempotency.expiresAt",
  ])("rejects unreadable create instant at %s", (path) => {
    const value = bookingCommand();
    replaceField(value, path, "9999-12-31T23:00:00-15:59");
    expect(() => encodeCommand(value)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", value: `command.${path.replace(".0.", "[0].")}` },
      }),
    );
  });

  it("normalizes protocol instants while preserving opaque fields and the caller's command", () => {
    const input = bookingCommand();
    const short = "2026-02-10T14:45+05:45";
    input.booking.startsAt = short;
    input.booking.allocations[0]!.blockedStartsAt = short;
    input.booking.cancellation!.at = short;
    input.idempotency!.expiresAt = short;
    input.event.at = short;
    input.event.payload = { at: short };
    input.booking.metadata = { startsAt: short };
    const before = structuredClone(input);

    const wire = JSON.parse(encodeCommand(input));
    const expected = "2026-02-10T09:00:00.000Z";
    expect(wire).toMatchObject({
      booking: {
        startsAt: expected,
        cancellation: { at: expected },
        allocations: [{ blockedStartsAt: expected }],
        metadata: { startsAt: short },
      },
      event: { at: expected, payload: { at: short } },
      idempotency: { expiresAt: expected },
    });
    expect(input).toEqual(before);
  });

  it("leaves time-like keys in opaque payloads and metadata alone", () => {
    const value = bookingCommand();
    value.booking.metadata = { timeZone: "Not/AZone", at: "not an instant" };
    value.event.payload = { startsAt: "not an instant" };
    expect(JSON.parse(encodeCommand(value))).toEqual({ v: 1, ...value });
  });
});

function otherTimeCases(): { command: BookingCommand; path: string }[] {
  const create = bookingCommand();
  const at = create.booking.createdAt;
  const moved: BookingCommand = {
    type: "booking.reschedule",
    tenantId: "a",
    bookingId: "b",
    expectedVersion: 1,
    idempotency: create.idempotency,
    event: create.event,
    startsAt: at,
    endsAt: create.booking.endsAt,
    allocations: create.booking.allocations,
  };
  const status = command({});
  if (status.type !== "booking.setStatus") throw new Error("Expected status command");
  status.cancellation = { at, reason: null };
  const resource: BookingCommand = {
    type: "resource.upsert",
    tenantId: "a",
    resource: {
      id: "r",
      tenantId: "a",
      kind: "person",
      name: "Host",
      defaultScheduleId: null,
      metadata: {},
      archivedAt: at,
      createdAt: at,
      updatedAt: at,
    },
  };
  const bookingType: BookingCommand = {
    type: "bookingType.upsert",
    tenantId: "a",
    bookingType: {
      id: "bt",
      tenantId: "a",
      name: "Visit",
      slug: null,
      durationMinutes: 30,
      slotIntervalMinutes: 30,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
      minNoticeMinutes: 0,
      bookingWindow: { kind: "rolling", days: 7 },
      assignments: [],
      metadata: {},
      archivedAt: at,
      createdAt: at,
      updatedAt: at,
    },
  };
  const cases: { command: BookingCommand; path: string }[] = [];
  for (const path of [
    "startsAt",
    "endsAt",
    "allocations.0.startsAt",
    "allocations.0.endsAt",
    "allocations.0.blockedStartsAt",
    "allocations.0.blockedEndsAt",
    "event.at",
    "idempotency.expiresAt",
  ]) {
    cases.push({ command: moved, path });
  }
  cases.push({ command: status, path: "cancellation.at" });
  for (const field of ["createdAt", "updatedAt", "archivedAt"]) {
    cases.push({ command: resource, path: `resource.${field}` });
    cases.push({ command: bookingType, path: `bookingType.${field}` });
  }
  for (const field of ["createdAt", "updatedAt"]) {
    cases.push({ command: scheduleCommand("UTC"), path: `schedule.${field}` });
  }
  cases.push({
    command: { type: "idempotency.purgeExpired", tenantId: "a", before: at },
    path: "before",
  });
  return cases;
}

it.each(otherTimeCases())(
  "PC1: rejects unreadable $command.type instant at $path",
  ({ command: input, path }) => {
    const value = structuredClone(input);
    replaceField(value, path, "9999-12-31T23:00:00-15:59");
    expect(() => encodeCommand(value)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", value: `command.${path.replace(".0.", "[0].")}` },
      }),
    );
  },
);
