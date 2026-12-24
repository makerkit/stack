import {
  applySchedulingPolicy,
  readSchedulingOptions,
  schedulingIdentity,
  type SchedulingOverrides,
} from "../../internal/scheduling-policy.ts";
import { executeBookingMutation } from "../../internal/booking-mutation.ts";
import { approvalWindowClosed, assertApprovalsSupported } from "../../internal/approvals.ts";
import { afterBooking, assertAfterHookScope, beforeBooking } from "../../internal/booking-hooks.ts";
import { assertHoldsSupported, assertTimedBooking, validateHoldTtl } from "../../internal/holds.ts";
import { bookingLimitReached, commandLimitPeriods } from "../../internal/booking-limits.ts";
import { normalizeSeatCount } from "../../internal/capacity.ts";
import {
  BookingError,
  fromEpochMs,
  parseInstant,
  parseTimeZone,
  toEpochMs,
} from "@makerkit/booking-core";
import type { Attendee, Booking, JsonObject, Slot } from "@makerkit/booking-core";
import type { BookingCommand, CommandIdempotency } from "../../adapter.ts";
import { bookingLimitError, invalidCommandResult } from "../../internal/command-result.ts";
import { createOperationContext } from "../../internal/context.ts";
import type { OperationContext, ServiceContext } from "../../internal/context.ts";
import { writeUnderCurrentConfiguration } from "../../internal/current-configuration.ts";
import { transformBookingMetadata, validateMetadata } from "../../internal/metadata.ts";
import {
  createIdempotency,
  replayIdempotency,
  recheckIdempotency,
} from "../../internal/idempotency.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import {
  bookingAdmission,
  isHistoricalRoundRobin,
  readSlotBlockedRanges,
  resolveSlotContext,
  validateSlotRequest,
} from "../../internal/slot-context.ts";
import type { SlotContext } from "../../internal/slot-context.ts";
import {
  assertIdentifier,
  assertString,
  parseField,
  snapshotArray,
  snapshotInput,
  validationError,
} from "../../internal/validation.ts";
import type { OperationOptions } from "../../options.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type {
  AttendeeInput,
  BookingsNamespace,
  CreateBookingInput,
} from "../../namespaces/bookings.ts";
import { validateBookingDuration } from "../booking-types/create-read.ts";

/** Creates confirmed bookings through the same authorized engine context as availability. */
export function createBookingCreate<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): BookingsNamespace<Tx, MIn, MOut, true>["create"] {
  return createReservation(context, tenantId, false);
}

export function createBookingHold<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): BookingsNamespace<Tx, MIn, MOut, true>["hold"] {
  return createReservation(context, tenantId, true);
}

function createReservation<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  hold: boolean,
): BookingsNamespace<Tx, MIn, MOut, true>["create"] {
  return async (input, options) => {
    input = snapshotInput(input);
    const scheduling = readSchedulingOptions(context, options, hold ? "hold" : "create");
    options = validateOperationOptions(context, options);
    let holdTtlMinutes: number | undefined;
    if (hold) {
      assertHoldsSupported(context);
      holdTtlMinutes = validateHoldTtl("ttlMinutes" in input ? input.ttlMinutes : undefined);
    }
    const prepared = prepareBookingCreate(context, tenantId, input);
    const idempotency = await createIdempotency(
      prepared.operation,
      hold ? "bookings.hold" : "bookings.create",
      input.idempotencyKey,
      holdTtlMinutes === undefined
        ? { ...prepared.request, ...schedulingIdentity(scheduling) }
        : { ...prepared.request, ttlMinutes: holdTtlMinutes },
    );
    const replay = await replayIdempotency(context, tenantId, idempotency, options);
    if (replay !== null) {
      if (hold) assertTimedBooking(replay, tenantId);
      return replay as Booking<MOut>;
    }

    try {
      const event = hold ? "booking.held" : "booking.created";
      assertAfterHookScope(context, event, options);
      const metadata = await prepareReservationMetadata(
        context,
        prepared,
        prepared.startsAt,
        holdTtlMinutes,
        options,
        scheduling,
      );
      const result = await writeUnderCurrentConfiguration(
        prepared.startsAt,
        async () =>
          applySchedulingPolicy(
            await resolveSlotContext(context, tenantId, prepared.input, options),
            scheduling,
          ),
        (slotContext) =>
          executeBookingCreate(context, prepared, {
            startsAt: prepared.startsAt,
            metadata,
            idempotency,
            options,
            slotContext,
            ...(holdTtlMinutes === undefined ? {} : { holdTtlMinutes }),
          }),
      );
      if (!result.replayed) await afterBooking(context, event, tenantId, result.booking);
      return result.booking as Booking<MOut>;
    } catch (error) {
      const replayed = await recheckIdempotency(context, tenantId, idempotency, error, options);
      if (hold) assertTimedBooking(replayed, tenantId);
      return replayed as Booking<MOut>;
    }
  };
}

export function prepareBookingCreate<Tx, MIn extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: CreateBookingInput<MIn>,
) {
  assertIdentifier(input.bookingTypeId, ["bookingTypeId"]);
  if (input.resourceId !== undefined) assertIdentifier(input.resourceId, ["resourceId"]);

  const startsAt = parseField(input.startsAt, ["startsAt"], parseInstant);
  if (input.durationMinutes !== undefined) validateBookingDuration(input.durationMinutes);
  const seats = normalizeSeatCount(input.seats, "seats");
  const { attendees, requestAttendees } = validateAttendees(input.attendees);
  const operation = createOperationContext(context, tenantId);
  const rawMetadata = validateMetadata(input.metadata);
  const request: JsonObject = {
    bookingTypeId: input.bookingTypeId,
    startsAt,
    attendees: requestAttendees,
    metadata: rawMetadata,
    ...(seats === 1 ? {} : { seats }),
    ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
    ...(input.durationMinutes === undefined ? {} : { durationMinutes: input.durationMinutes }),
  };

  return { input, operation, startsAt, attendees, requestAttendees, rawMetadata, request };
}

type PreparedBookingCreate<Tx> = ReturnType<typeof prepareBookingCreate<Tx, JsonObject>>;

/** Runs reservation policy on a normalized copy before validating the effective metadata. */
export async function prepareReservationMetadata<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  prepared: PreparedBookingCreate<Tx>,
  startsAt: string,
  ttlMinutes?: number,
  options?: OperationOptions<Tx>,
  scheduling?: SchedulingOverrides,
): Promise<JsonObject> {
  const { input, operation, rawMetadata, requestAttendees } = prepared;
  const payload = {
    bookingTypeId: input.bookingTypeId,
    startsAt,
    ...(input.metadata === undefined ? {} : { metadata: rawMetadata }),
    ...(input.attendees === undefined ? {} : { attendees: requestAttendees }),
    ...(input.durationMinutes === undefined ? {} : { durationMinutes: input.durationMinutes }),
    ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
    ...(input.seats === undefined ? {} : { seats: input.seats }),
    ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
  };
  const result =
    ttlMinutes === undefined
      ? await beforeBooking(
          context,
          "booking.create",
          operation.tenantId,
          payload,
          options,
          scheduling,
        )
      : await beforeBooking(
          context,
          "booking.hold",
          operation.tenantId,
          { ...payload, ttlMinutes },
          options,
        );
  const metadata = result === undefined ? rawMetadata : readHookMetadata(result);
  return (await transformBookingMetadata(metadata, context.metadata?.booking)).output;
}

function readHookMetadata(result: { metadata: JsonObject }): JsonObject {
  const fields = snapshotInput(result, ["hooks", "before"]);
  if (fields.metadata === undefined) {
    throw validationError("invalid_hook", undefined, ["hooks", "before", "metadata"]);
  }
  return validateMetadata(fields.metadata, ["hooks", "before", "metadata"]);
}

interface SeriesOccurrence {
  id: string;
  index: number;
  firstStart: string;
  last: boolean;
}

interface ExecuteBookingCreateOptions<Tx> {
  startsAt: string;
  metadata: JsonObject;
  idempotency: CommandIdempotency | null;
  options: OperationOptions<Tx> | undefined;
  /** The configuration to evaluate against; storage verifies its versions before writing. */
  slotContext: SlotContext;
  series?: SeriesOccurrence;
  seriesDurationMinutes?: number;
  holdTtlMinutes?: number;
}

/** Uses the normal eligibility and command path for both a single booking and a series occurrence. */
export async function executeBookingCreate<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  { input, operation, attendees }: PreparedBookingCreate<Tx>,
  {
    startsAt,
    metadata,
    idempotency,
    options,
    slotContext,
    series,
    seriesDurationMinutes,
    holdTtlMinutes,
  }: ExecuteBookingCreateOptions<Tx>,
): Promise<{ booking: Booking; replayed: boolean }> {
  const { tenantId } = operation;
  assertBookingTypeAccepts(
    context,
    slotContext.bookingType,
    input.bookingTypeId,
    seriesDurationMinutes ?? input.durationMinutes,
    holdTtlMinutes,
  );
  if (approvalWindowClosed(slotContext.bookingType, startsAt, operation.now)) {
    throw new BookingError("MIN_NOTICE_VIOLATION", "Requested slot is unavailable", {
      details: { reason: "min_notice", value: startsAt },
    });
  }

  const preserveRotation = isHistoricalRoundRobin(
    context,
    slotContext,
    input.resourceId,
    startsAt,
    operation.nowMs,
  );
  const blocked = await readSlotBlockedRanges(
    context,
    tenantId,
    slotContext,
    { startsAt },
    options,
  );
  const result = validateSlotRequest(
    slotContext,
    blocked,
    startsAt,
    operation.now,
    context.maxRangeDays,
  );
  if (!result.valid) {
    throw new BookingError(result.code, "Requested slot is unavailable", {
      details: result.details,
    });
  }
  if (await bookingLimitReached(context, tenantId, slotContext.bookingType, result.slot, options)) {
    throw bookingLimitError(startsAt);
  }

  const bookingCommand = buildCreateCommand(
    operation,
    slotContext,
    result.slot,
    attendees,
    metadata,
    series,
    holdTtlMinutes,
  );
  bookingCommand.idempotency = idempotency;
  const command: BookingCommand = slotContext.selectOne
    ? {
        ...bookingCommand,
        type: "booking.createRoundRobin",
        ...(preserveRotation ? { preserveRotation: true as const } : {}),
        expectedBookingTypeVersion: slotContext.bookingType.version,
      }
    : bookingCommand;
  const { booking, replayed } = await executeBookingMutation(context, command, options);
  if (!replayed) assertCreatedAsCommanded(booking, bookingCommand, series, holdTtlMinutes);
  if (holdTtlMinutes !== undefined) assertTimedBooking(booking, tenantId);
  return { booking, replayed };
}

/** Rejects approval holds, unsupported approvals and a duration the booking type does not offer. */
function assertBookingTypeAccepts<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  bookingType: SlotContext["bookingType"],
  bookingTypeId: string,
  requestedDuration: number | undefined,
  holdTtlMinutes: number | undefined,
): void {
  if (bookingType.requiresConfirmation === true) {
    assertApprovalsSupported(context);
    if (holdTtlMinutes !== undefined) {
      throw validationError("approval_hold_unsupported", bookingTypeId, ["bookingTypeId"]);
    }
  }
  validateBookingDuration(bookingType.durationMinutes);
  if (requestedDuration !== undefined && requestedDuration !== bookingType.durationMinutes) {
    throw validationError("duration_mismatch", requestedDuration, ["durationMinutes"]);
  }
}

/** A fresh write must keep the generated id where callers rely on it, and request approval when asked. */
function assertCreatedAsCommanded(
  booking: Booking,
  command: Extract<BookingCommand, { type: "booking.create" }>,
  series: SeriesOccurrence | undefined,
  holdTtlMinutes: number | undefined,
): void {
  const mustMatchGeneratedId =
    series !== undefined || command.requestApproval || holdTtlMinutes !== undefined;
  if (mustMatchGeneratedId && booking.id !== command.booking.id) throw invalidCommandResult();
  if (command.requestApproval && booking.approvalRequired !== true) throw invalidCommandResult();
}

function validateAttendees(value: unknown): {
  attendees: Attendee[];
  requestAttendees: (AttendeeInput & JsonObject)[];
} {
  if (value === undefined) {
    return { attendees: [], requestAttendees: [] };
  }

  const requestAttendees: (AttendeeInput & JsonObject)[] = [];
  const attendees = snapshotArray(value, ["attendees"]).map((entry, index) => {
    const path = ["attendees", index];
    const attendee = snapshotInput(entry, path) as AttendeeInput;
    assertString(attendee.name, [...path, "name"]);
    assertString(attendee.email, [...path, "email"]);
    if (attendee.externalId !== undefined) {
      assertIdentifier(attendee.externalId, [...path, "externalId"]);
    }

    if (attendee.role !== undefined) {
      assertString(attendee.role, [...path, "role"]);
    }

    const timeZone =
      attendee.timeZone === undefined
        ? undefined
        : parseField(attendee.timeZone, [...path, "timeZone"], parseTimeZone);
    const metadata = validateMetadata(attendee.metadata, [...path, "metadata"]);
    requestAttendees.push({
      name: attendee.name,
      email: attendee.email,
      metadata,
      ...(timeZone === undefined ? {} : { timeZone }),
      ...(attendee.externalId === undefined ? {} : { externalId: attendee.externalId }),
      ...(attendee.role === undefined ? {} : { role: attendee.role }),
    });

    return {
      name: attendee.name,
      email: attendee.email,
      timeZone: timeZone ?? null,
      externalId: attendee.externalId ?? null,
      role: attendee.role ?? "attendee",
      metadata,
    };
  });

  return { attendees, requestAttendees };
}

function buildCreateCommand(
  operation: OperationContext,
  context: SlotContext,
  slot: Slot,
  attendees: Attendee[],
  metadata: JsonObject,
  series: SeriesOccurrence | undefined,
  holdTtlMinutes: number | undefined,
): Extract<BookingCommand, { type: "booking.create" }> {
  const { bookingType, seats } = context;
  const { startsAt, endsAt } = slot;
  const bookingId = series?.index === 0 ? series.id : operation.generateId("bk");
  const allocations = slot.resourceIds.map((resourceId) => ({
    resourceId,
    ...(seats === 1 ? {} : { seats }),
    startsAt,
    endsAt,
    // Snapshot buffers now; later configuration edits must not change these bounds.
    blockedStartsAt: fromEpochMs(toEpochMs(startsAt) - bookingType.bufferBeforeMinutes * 60_000),
    blockedEndsAt: fromEpochMs(toEpochMs(endsAt) + bookingType.bufferAfterMinutes * 60_000),
  }));

  let status: "held" | "pending" | "confirmed" = "confirmed";
  if (holdTtlMinutes !== undefined) status = "held";
  else if (bookingType.requiresConfirmation === true) status = "pending";

  // All members must still be admissible when the last one is written. The first
  // start is the earliest, including for a series crossing a DST transition.
  const admission = bookingAdmission(context, slot.resourceIds, series?.firstStart ?? startsAt);
  if (series && bookingType.requiresConfirmation && bookingType.minNoticeMinutes === 0) {
    admission.noticeThrough = fromEpochMs(toEpochMs(series.firstStart) - 1);
  }

  return {
    type: "booking.create",
    admission: series?.last ? { ...admission, completeSeries: true } : admission,
    ...commandLimitPeriods(bookingType, slot),
    tenantId: operation.tenantId,
    idempotency: null,
    ...(holdTtlMinutes === undefined ? {} : { holdTtlMinutes }),
    ...(bookingType.requiresConfirmation === true ? { requestApproval: true } : {}),
    booking: {
      id: bookingId,
      tenantId: operation.tenantId,
      bookingTypeId: bookingType.id,
      ...(series === undefined ? {} : { seriesId: series.id, seriesIndex: series.index }),
      status,
      startsAt,
      endsAt,
      allocations,
      attendees,
      metadata,
      version: 1,
      cancellation: null,
      createdAt: operation.now,
      updatedAt: operation.now,
    },
    event: {
      id: operation.generateId("evt"),
      tenantId: operation.tenantId,
      bookingId,
      type: "created",
      at: operation.now,
      payload: {
        v: 1,
        startsAt,
        endsAt,
        status,
      },
    },
  };
}
