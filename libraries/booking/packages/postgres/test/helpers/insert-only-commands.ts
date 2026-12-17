import type { BookingCommand } from "@makerkit/booking/adapter";

type ConfigurationUpsert = Extract<
  BookingCommand,
  { type: "resource.upsert" | "schedule.upsert" | "bookingType.upsert" }
>;

const timestamps = {
  createdAt: "2026-02-01T00:00:00.123Z",
  updatedAt: "2026-02-01T00:00:00.123Z",
};

/** Complete insert-only aggregates, including children and an atomic resource default. */
export function insertOnlyCommands(id: string, tenantId = "a"): ConfigurationUpsert[] {
  return [
    {
      type: "resource.upsert",
      tenantId,
      expectedVersion: 0,
      resource: {
        id,
        tenantId,
        kind: "person",
        name: "Original resource",
        defaultScheduleId: null,
        metadata: { original: true },
        archivedAt: null,
        ...timestamps,
      },
    },
    {
      type: "schedule.upsert",
      tenantId,
      expectedVersion: 0,
      defaultForResourceId: "host",
      resourceUpdatedAt: timestamps.updatedAt,
      schedule: {
        id,
        tenantId,
        resourceId: "host",
        name: "Original schedule",
        timeZone: "UTC",
        rules: [{ weekday: 1, start: "09:00", end: "10:00" }],
        overrides: [{ date: "2026-02-10", intervals: [{ start: "11:00", end: "12:00" }] }],
        ...timestamps,
      },
    },
    {
      type: "bookingType.upsert",
      tenantId,
      expectedVersion: 0,
      bookingType: {
        id,
        tenantId,
        name: "Original booking type",
        slug: null,
        durationMinutes: 30,
        slotIntervalMinutes: 30,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
        minNoticeMinutes: 0,
        bookingWindow: { kind: "rolling", days: 30 },
        assignments: [{ resourceId: "host", scheduleId: null }],
        metadata: { original: true },
        archivedAt: null,
        ...timestamps,
      },
    },
  ];
}

/** Seed resource for schedule ownership/defaults and booking-type assignments. */
export function insertOnlyHost(tenantId = "a"): BookingCommand {
  return insertOnlyCommands("host", tenantId)[0]!;
}

/**
 * Gives insertOnlyHost a default schedule ("hours"). The booking type fixture's assignment has
 * no schedule of its own, and an active one is refused (`conflict`) without a default.
 */
export function insertOnlyHostDefault(tenantId = "a"): BookingCommand {
  return insertOnlyCommands("hours", tenantId)[1]!;
}

/** A different aggregate that must never overwrite the successful insertion. */
export function replacementCommand(command: ConfigurationUpsert): ConfigurationUpsert {
  switch (command.type) {
    case "resource.upsert":
      return { ...command, resource: { ...command.resource, name: "Replacement", metadata: {} } };
    case "schedule.upsert":
      return {
        ...command,
        schedule: { ...command.schedule, name: "Replacement", rules: [], overrides: [] },
      };
    case "bookingType.upsert":
      return {
        ...command,
        bookingType: { ...command.bookingType, name: "Replacement", assignments: [] },
      };
  }
}
