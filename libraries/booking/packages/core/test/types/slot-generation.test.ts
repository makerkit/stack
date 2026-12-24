import * as core from "@makerkit/booking-core";
import type {
  BookingGuardInput,
  CancelBookingGuardOptions,
  GenerateSlotsInput,
  GenerateSlotsOptions,
  GenerateSlotsResult,
  GroupSlotsByDayInput,
  GroupSlotsByDayOptions,
  GroupSlotsByDayResult,
  IntervalMs,
  LocalParts,
  Slot,
  SlotBlockedRange,
  SlotBookingRules,
  SlotContextInput,
  SlotRejectionCode,
  SlotRejectionReason,
  ToLocalPartsInput,
  ValidateBookingRequestInput,
  ValidateBookingRequestResult,
} from "@makerkit/booking-core";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";

// Reject methods and non-JSON values recursively, including Date and Temporal objects.
type JsonOutput<T> = T extends string | number | boolean | null
  ? T
  : T extends (...args: never[]) => unknown
    ? never
    : T extends readonly (infer Item)[]
      ? JsonOutput<Item>[]
      : { [Key in keyof T]: JsonOutput<T[Key]> };

const bookingType: SlotBookingRules = {
  durationMinutes: 30,
  bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0,
  minNoticeMinutes: 0,
  bookingWindow: { kind: "rolling", days: 7 },
};
const context: SlotContextInput = {
  schedule: {
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: "2026-06-01", intervals: [{ start: "09:00", end: "10:00" }] }],
  },
  bookingType,
  resourceIds: ["resource"],
  blocked: [],
  now: new Date("2026-06-01T08:00:00.000Z"),
};
const input: GenerateSlotsInput = {
  ...context,
  range: { from: "2026-06-01T09:00:00Z", to: "2026-06-01T10:00:00Z" },
};
const firstSlot: Slot = {
  startsAt: "2026-06-01T09:00:00.000Z",
  endsAt: "2026-06-01T09:30:00.000Z",
  resourceIds: ["resource"],
};

describe("US015 built package root (ADR-0004/0005/0006; I5/I6/S1)", () => {
  it("lists slots and validates the same starts with synchronous object contracts", () => {
    const options: GenerateSlotsOptions = { maxCandidates: 100, maxBusyRanges: 100 };
    const generated: GenerateSlotsResult = core.generateSlots(input, options);
    expect(generated.slots).toEqual([
      firstSlot,
      { ...firstSlot, startsAt: firstSlot.endsAt, endsAt: "2026-06-01T10:00:00.000Z" },
    ]);

    const request: ValidateBookingRequestInput = { ...context, startsAt: firstSlot.startsAt };
    const accepted: ValidateBookingRequestResult = core.validateBookingRequest(request, options);
    expect(accepted).toEqual({ valid: true, slot: firstSlot });

    const rejected = core.validateBookingRequest({ ...request, startsAt: "2026-06-01T09:07Z" });
    expect(rejected).toEqual({
      valid: false,
      code: "OUTSIDE_AVAILABILITY",
      details: { reason: "off_grid", value: "2026-06-01T09:07:00.000Z" },
    });
    expect(
      core.validateBookingRequestForStaff(
        { ...request, startsAt: "2026-06-01T09:07Z" },
        { placement: "manual" },
      ),
    ).toEqual({
      valid: true,
      slot: {
        ...firstSlot,
        startsAt: "2026-06-01T09:07:00.000Z",
        endsAt: "2026-06-01T09:37:00.000Z",
      },
    });
    expectTypeOf<GenerateSlotsOptions>().not.toHaveProperty("placement");
    if (!rejected.valid) {
      expectTypeOf(rejected.code).toEqualTypeOf<SlotRejectionCode>();
      expectTypeOf(rejected.details.reason).toEqualTypeOf<SlotRejectionReason>();
    }
    expectTypeOf<SlotBlockedRange>().toEqualTypeOf<IntervalMs>();
    expectTypeOf(core.generateSlots).returns.toEqualTypeOf<GenerateSlotsResult>();
    expectTypeOf(core.validateBookingRequest).returns.toEqualTypeOf<ValidateBookingRequestResult>();
  });

  it("presents and groups UTC slots using the explicit viewer zone", () => {
    const localInput: ToLocalPartsInput = {
      instant: firstSlot.startsAt,
      timeZone: "Asia/Kathmandu",
    };
    const local: LocalParts = core.toLocalParts(localInput);
    expect(local).toEqual({
      date: "2026-06-01",
      time: "14:45",
      second: 0,
      millisecond: 0,
      offset: "+05:45",
      timeZone: "Asia/Kathmandu",
    });

    const grouping: GroupSlotsByDayInput = { slots: [firstSlot], timeZone: localInput.timeZone };
    const options: GroupSlotsByDayOptions = { maxSlots: 10 };
    const grouped: GroupSlotsByDayResult = core.groupSlotsByDay(grouping, options);
    expect(grouped).toEqual({ days: [{ date: local.date, slots: [firstSlot] }] });
    expectTypeOf(core.toLocalParts).returns.toEqualTypeOf<LocalParts>();
    expectTypeOf(core.groupSlotsByDay).returns.toEqualTypeOf<GroupSlotsByDayResult>();
  });

  it("publishes both lifecycle guards with their shared input and trusted cutoff option", () => {
    const guard: BookingGuardInput = {
      booking: { status: "confirmed", startsAt: firstSlot.startsAt },
      now: firstSlot.startsAt,
    };
    const options: CancelBookingGuardOptions = { allowStarted: true };
    expect(core.assertCanCancelBooking(guard, options)).toEqual({ allowed: true });
    expect(core.assertCanRescheduleBookingForStaff(guard, options)).toEqual({ allowed: true });
    expectTypeOf(core.assertCanCancelBooking).returns.toEqualTypeOf<{ allowed: true }>();
    expectTypeOf(core.assertCanRescheduleBooking).returns.toEqualTypeOf<{ allowed: true }>();
  });

  it("keeps every helper output recursively serializable without Date or Temporal", () => {
    type Outputs =
      | GenerateSlotsResult
      | ValidateBookingRequestResult
      | LocalParts
      | GroupSlotsByDayResult
      | ReturnType<typeof core.assertCanCancelBooking>
      | ReturnType<typeof core.assertCanRescheduleBooking>;

    expectTypeOf<Outputs>().toExtend<JsonOutput<Outputs>>();
    expectTypeOf<Date>().not.toExtend<JsonOutput<Date>>();

    const outputs = [
      core.generateSlots(input),
      core.validateBookingRequest({ ...context, startsAt: firstSlot.startsAt }),
      core.toLocalParts({ instant: firstSlot.startsAt, timeZone: "UTC" }),
      core.groupSlotsByDay({ slots: [firstSlot], timeZone: "UTC" }),
    ];
    expect(JSON.parse(JSON.stringify(outputs))).toEqual(outputs);
  });

  it("keeps internal predicates out of the runtime and declaration exports", () => {
    const internalNames = [
      "validateSlotInput",
      "enumerateSlotStarts",
      "prepareSlotAvailability",
      "isBookedRangeAvailable",
      "prepareBlockedRanges",
      "findBlockedConflict",
      "findExternalBusyConflict",
      "checkMinimumNotice",
      "getRollingWindowEndMs",
      "checkBookingWindow",
      "evaluateSlotCandidate",
      "expandScheduleMs",
      "Temporal",
    ] as const;
    expect(
      Object.keys(core).filter((name) => internalNames.some((internal) => internal === name)),
    ).toEqual([]);

    expectTypeOf<Extract<keyof typeof core, (typeof internalNames)[number]>>().toBeNever();
  });
});
