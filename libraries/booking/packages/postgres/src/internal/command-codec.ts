import { BOOKING_EVENT_TYPES, BookingError, isBookingError } from "@makerkit/booking";
import { parseInstant, parsePlainDate, parseTimeZone } from "@makerkit/booking/adapter";
import type { Allocation, BookingCancellation } from "@makerkit/booking";
import { decodeJsonObject } from "./rows/scalars.ts";
import { boundedPath, commandPath } from "./diagnostic-path.ts";
import { BOOKING_COMMAND_TYPES, COMMAND_FAILURE_REASONS } from "@makerkit/booking/adapter";
import type { BookingCommand, BookingLimitPeriods, CommandResult } from "@makerkit/booking/adapter";

function invalid(reason: string): BookingError {
  return new BookingError("ADAPTER_ERROR", "Invalid booking command protocol.", {
    details: { reason, value: "command" },
  });
}

function validateText(value: string, path: string): void {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);

    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);

      if (next >= 0xdc00 && next <= 0xdfff) {
        index++;
        continue;
      }
    } else if (code !== 0 && (code < 0xdc00 || code > 0xdfff)) {
      continue;
    }

    throw new BookingError("VALIDATION_FAILED", "Command contains invalid text.", {
      details: { reason: "invalid_text", value: path },
    });
  }
}

interface TextTask {
  value: unknown;
  path: (string | number)[];
  jsonDepth: number;
}

type TextTraversalTask = TextTask | { leave: object };

function enqueueTextChildren(
  task: TextTask,
  value: object,
  tasks: TextTraversalTask[],
  jsonRoots: unknown[],
): void {
  const { path, jsonDepth } = task;
  for (const [key, item] of Object.entries(value)) {
    validateText(key, commandPath(path));
    const childDepth = jsonDepth > 0 ? jsonDepth + 1 : 0;
    const startsJson = key === "metadata" || key === "payload";
    if (startsJson && jsonDepth === 0) jsonRoots.push(item);
    tasks.push({
      value: item,
      path: [...path, Array.isArray(value) ? Number(key) : key],
      jsonDepth: childDepth || (startsJson ? 1 : 0),
    });
  }
}

function validateCommandText(command: unknown): void {
  const tasks: TextTraversalTask[] = [{ value: command, path: ["command"], jsonDepth: 0 }];
  const ancestors = new Set<object>();
  const jsonRoots: unknown[] = [];

  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if ("leave" in task) {
      ancestors.delete(task.leave);
      continue;
    }

    const { value, path, jsonDepth } = task;
    if (typeof value === "string") {
      validateText(value, commandPath(path));
      continue;
    }

    if (typeof value !== "object" || value === null) continue;
    if (ancestors.has(value)) throw invalid("command_invalid");

    // Count containers from one at the metadata/payload root, including arrays.
    // Anything the codec accepts the decoders can read.
    if (jsonDepth > 64) {
      throw new BookingError("VALIDATION_FAILED", "Metadata exceeds 64 nesting levels.", {
        details: { reason: "metadata_too_deep", value: commandPath(path), path: boundedPath(path) },
      });
    }

    ancestors.add(value);
    tasks.push({ leave: value });

    enqueueTextChildren(task, value, tasks, jsonRoots);
  }

  for (const root of jsonRoots) decodeJsonObject(root, "metadata");
}

function parseCommandTime(
  value: string,
  path: string,
  parser: (input: string) => string = parseInstant,
): string {
  try {
    return parser(value);
  } catch (error) {
    if (isBookingError(error, "VALIDATION_FAILED")) {
      const reason = error.details.reason;

      throw new BookingError("VALIDATION_FAILED", "Command contains invalid time.", {
        details: { reason, value: path },
      });
    }

    throw error;
  }
}

function normalizeEntityTimes<
  T extends { createdAt: string; updatedAt: string; archivedAt?: string | null },
>(entity: T, path: string): T {
  const normalized = {
    ...entity,
    createdAt: parseCommandTime(entity.createdAt, `${path}.createdAt`),
    updatedAt: parseCommandTime(entity.updatedAt, `${path}.updatedAt`),
  };
  if (entity.archivedAt != null)
    normalized.archivedAt = parseCommandTime(entity.archivedAt, `${path}.archivedAt`);
  return normalized;
}

function normalizeBookingTimes<
  T extends { startsAt: string; endsAt: string; allocations: Allocation[] },
>(booking: T, path: string): T {
  const allocations = booking.allocations.map((allocation, index) => {
    const normalized = { ...allocation };
    for (const field of ["startsAt", "endsAt", "blockedStartsAt", "blockedEndsAt"] as const) {
      normalized[field] = parseCommandTime(
        allocation[field],
        `${path}.allocations[${index}].${field}`,
      );
    }
    return normalized;
  });
  return {
    ...booking,
    startsAt: parseCommandTime(booking.startsAt, `${path}.startsAt`),
    endsAt: parseCommandTime(booking.endsAt, `${path}.endsAt`),
    allocations,
  };
}

function normalizeCancellation(value: BookingCancellation | null, path: string) {
  if (value === null) return null;
  return { ...value, at: parseCommandTime(value.at, `${path}.at`) };
}

function normalizeLimitPeriods(limitPeriods: BookingLimitPeriods): BookingLimitPeriods {
  const path = "command.limitPeriods";
  parseCommandTime(limitPeriods.timeZone, `${path}.timeZone`, parseTimeZone);

  return {
    ...limitPeriods,
    periods: limitPeriods.periods.map((period, index) => ({
      ...period,
      startsAt: parseCommandTime(period.startsAt, `${path}.periods[${index}].startsAt`),
      endsAt: parseCommandTime(period.endsAt, `${path}.periods[${index}].endsAt`),
    })),
  };
}

function normalizeCommandTimes(input: BookingCommand): BookingCommand {
  // Copy only protocol-owned fields. Metadata and event payloads can contain
  // identically named keys, and their JSON must reach storage unchanged.
  const command = { ...input };
  if ("event" in command) {
    if ("originalStartsAt" in command) {
      command.originalStartsAt = parseCommandTime(
        command.originalStartsAt ?? "",
        "command.originalStartsAt",
      );
    }
    if ("admission" in command && command.admission?.noticeThrough !== undefined) {
      command.admission = {
        ...command.admission,
        noticeThrough: parseCommandTime(
          command.admission.noticeThrough,
          "command.admission.noticeThrough",
        ),
      };
    }
    if ("limitPeriods" in command && command.limitPeriods !== undefined) {
      command.limitPeriods = normalizeLimitPeriods(command.limitPeriods);
    }
    if (!BOOKING_EVENT_TYPES.includes(command.event.type)) throw invalid("command_invalid");

    command.event = {
      ...command.event,
      at: parseCommandTime(command.event.at, "command.event.at"),
    };
    if (command.idempotency !== null) {
      command.idempotency = {
        ...command.idempotency,
        expiresAt: parseCommandTime(command.idempotency.expiresAt, "command.idempotency.expiresAt"),
      };
    }
  }

  switch (command.type) {
    case "booking.create":
    case "booking.createRoundRobin": {
      const booking = normalizeEntityTimes(command.booking, "command.booking");
      command.booking = normalizeBookingTimes(booking, "command.booking");
      command.booking.cancellation = normalizeCancellation(
        booking.cancellation,
        "command.booking.cancellation",
      );

      for (const [index, attendee] of booking.attendees.entries()) {
        if (attendee.timeZone !== null) {
          parseCommandTime(
            attendee.timeZone,
            `command.booking.attendees[${index}].timeZone`,
            parseTimeZone,
          );
        }
      }
      break;
    }
    case "booking.reschedule":
      return normalizeBookingTimes(command, "command");
    case "booking.setStatus":
      command.cancellation = normalizeCancellation(command.cancellation, "command.cancellation");
      break;
    case "resource.upsert":
      command.resource = normalizeEntityTimes(command.resource, "command.resource");
      break;
    case "schedule.upsert":
      normalizeScheduleTimes(command);
      break;
    case "bookingType.upsert": {
      command.bookingType = normalizeEntityTimes(command.bookingType, "command.bookingType");
      const limitTimeZone = command.bookingType.bookingLimits?.timeZone;
      if (limitTimeZone !== undefined) {
        parseCommandTime(
          limitTimeZone,
          "command.bookingType.bookingLimits.timeZone",
          parseTimeZone,
        );
      }
      break;
    }
    case "idempotency.purgeExpired":
      command.before = parseCommandTime(command.before, "command.before");
      break;
    case "schedule.setOverrides":
      command.updatedAt = parseCommandTime(command.updatedAt, "command.updatedAt");
      validateOverrideDates(command.overrides, "command.overrides");
      break;
    case "schedule.delete":
      break;
  }

  return command;
}

function normalizeScheduleTimes(
  command: Extract<BookingCommand, { type: "schedule.upsert" }>,
): void {
  if (command.defaultForResourceId !== undefined && command.resourceUpdatedAt === undefined) {
    throw invalid("command_invalid");
  }

  if (command.resourceUpdatedAt !== undefined) {
    command.resourceUpdatedAt = parseCommandTime(
      command.resourceUpdatedAt,
      "command.resourceUpdatedAt",
    );
  }

  validateOverrideDates(command.schedule.overrides, "command.schedule.overrides");
  command.schedule = normalizeEntityTimes(command.schedule, "command.schedule");
  parseCommandTime(command.schedule.timeZone, "command.schedule.timeZone", parseTimeZone);
}

function validateOverrideDates(overrides: readonly { date: string }[], path: string): void {
  for (const [index, override] of overrides.entries()) {
    parseCommandTime(override.date, `${path}[${index}].date`, parsePlainDate);
  }
}

function validateConfigurationVersion(command: BookingCommand): void {
  if (
    command.type !== "resource.upsert" &&
    command.type !== "schedule.upsert" &&
    command.type !== "schedule.setOverrides" &&
    command.type !== "schedule.delete" &&
    command.type !== "bookingType.upsert"
  ) {
    return;
  }

  if (!("expectedVersion" in command)) return;

  const version = command.expectedVersion;

  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version <
      (command.type === "schedule.setOverrides" || command.type === "schedule.delete" ? 1 : 0) ||
    version > 2147483647
  ) {
    throw invalid("command_invalid");
  }
}

function commandAllocations(command: BookingCommand) {
  if ("booking" in command) return command.booking.allocations;
  if (command.type === "booking.reschedule") return command.allocations;
  return [];
}

/**
 * Serializes the private protocol with text and domain time validation.
 * The executor adds a v10 clock reading inside each clocked transaction attempt.
 */
export function encodeCommand(input: BookingCommand): string {
  try {
    if (!BOOKING_COMMAND_TYPES.includes(input.type)) throw invalid("command_invalid");
    validateCommandText(input);
    const command = normalizeCommandTimes(input);
    validateConfigurationVersion(command);
    if (
      command.type === "booking.createRoundRobin" &&
      command.preserveRotation !== undefined &&
      (command.preserveRotation !== true || command.booking.allocations.length !== 1)
    ) {
      throw invalid("command_invalid");
    }

    // Keep the envelope first and prevent an untyped caller from overriding it.
    const roundRobin =
      command.type === "booking.createRoundRobin" ||
      (command.type === "bookingType.upsert" &&
        command.bookingType.assignmentStrategy === "round-robin");
    const allocations = commandAllocations(command);
    const capacity =
      (command.type === "resource.upsert" && (command.resource.capacity ?? 1) > 1) ||
      allocations.some(({ seats }) => (seats ?? 1) > 1);
    const limits =
      command.type === "bookingType.upsert" &&
      (command.bookingType.bookingLimits !== undefined || command.clearBookingLimits === true);
    const series =
      "booking" in command &&
      (command.booking.seriesId !== undefined || command.booking.seriesIndex !== undefined);
    if (
      "admission" in command &&
      command.admission?.completeSeries !== undefined &&
      (!series ||
        command.admission.completeSeries !== true ||
        command.admission.noticeThrough === undefined)
    ) {
      throw invalid("command_invalid");
    }
    const holds =
      ("booking" in command && command.holdTtlMinutes !== undefined) ||
      (command.type === "booking.setStatus" && command.holdAction !== undefined);
    const approvals =
      ("booking" in command && command.requestApproval !== undefined) ||
      (command.type === "booking.setStatus" && command.approvalAction !== undefined) ||
      (command.type === "bookingType.upsert" &&
        command.bookingType.requiresConfirmation !== undefined);
    // Older databases have no limit time zone and would count the booking in UTC periods.
    const zonedLimits =
      ("limitPeriods" in command && command.limitPeriods !== undefined) ||
      (command.type === "bookingType.upsert" &&
        command.bookingType.bookingLimits?.timeZone !== undefined);
    let v = 1;
    if ("admission" in command && command.admission?.gapMinutes !== undefined) {
      const gap = command.admission.gapMinutes;
      if (!Number.isInteger(gap) || gap < 0 || gap > 2147483647) throw invalid("command_invalid");
      v = 13;
    } else if (zonedLimits) {
      v = 12;
    } else if (
      (command.type === "schedule.delete" && command.expectedVersion !== undefined) ||
      "originalStartsAt" in command ||
      ("admission" in command && command.admission?.noticeThrough !== undefined)
    ) {
      v = 11;
    } else if ("admission" in command && command.admission !== undefined) {
      v = 9;
    } else if (command.type === "booking.reschedule" && command.transfer !== undefined) {
      v = 8;
    } else if (approvals) {
      v = 7;
    } else if (holds) {
      v = 6;
    } else if (series) {
      v = 5;
    } else if (limits) {
      v = 4;
    } else if (capacity) {
      v = 3;
    } else if (roundRobin) {
      v = 2;
    }

    const wire = { v, ...command };
    wire.v = v;
    return JSON.stringify(wire);
  } catch (error) {
    if (error instanceof BookingError && error.code === "VALIDATION_FAILED") throw error;

    throw invalid("command_invalid");
  }
}

/** Strictly decodes a driver-parsed JSON result, rejecting unknown protocol shapes. */
export function decodeCommandResult(value: unknown): CommandResult {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    if (
      row.ok === true &&
      Object.keys(row).length === 4 &&
      typeof row.replayed === "boolean" &&
      (row.bookingId === null || typeof row.bookingId === "string") &&
      typeof row.affected === "number" &&
      Number.isSafeInteger(row.affected) &&
      row.affected >= 0
    ) {
      return {
        ok: true,
        replayed: row.replayed,
        bookingId: row.bookingId,
        affected: row.affected,
      };
    }
    if (row.ok === false && Object.keys(row).length === 2) {
      if (row.reason === "idempotency_clock_skew") {
        throw new BookingError(
          "VALIDATION_FAILED",
          "Idempotency expiry must follow command time.",
          {
            details: { reason: "idempotency_clock_skew", value: "command.idempotency.expiresAt" },
          },
        );
      }

      const reason = COMMAND_FAILURE_REASONS.find((known) => known === row.reason);
      if (reason !== undefined) return { ok: false, reason };
    }
  }
  throw invalid("command_result_invalid");
}
