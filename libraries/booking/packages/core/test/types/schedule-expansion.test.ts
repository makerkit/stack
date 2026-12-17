import { expect, expectTypeOf, it } from "vite-plus/test";
import { expandSchedule } from "../../src/index.ts";
import type {
  ExpandScheduleInput,
  ExpandScheduleOptions,
  ExpandScheduleResult,
  Interval,
  Schedule,
  ScheduleExpansionDefinition,
} from "../../src/index.ts";

it("accepts full schedules and exposes a synchronous object result with string endpoints", () => {
  const schedule: Schedule = {
    id: "schedule-1",
    tenantId: "tenant-1",
    resourceId: null,
    name: "Shared hours",
    timeZone: "UTC",
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
    overrides: [],
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const input: ExpandScheduleInput = {
    schedule,
    range: { from: "2026-06-08T00:00Z", to: new Date("2026-06-09T00:00Z") },
  };
  const options: ExpandScheduleOptions = { maxRangeDays: 62, maxIntervals: 100_000 };
  expectTypeOf<Schedule>().toExtend<ScheduleExpansionDefinition>();
  expectTypeOf<ScheduleExpansionDefinition>().toEqualTypeOf<
    Pick<Schedule, "timeZone" | "rules" | "overrides">
  >();
  expectTypeOf(expandSchedule(input, options)).toEqualTypeOf<ExpandScheduleResult>();
  expectTypeOf<ExpandScheduleResult>().toEqualTypeOf<{ intervals: Interval[] }>();
  expectTypeOf<ExpandScheduleResult["intervals"][number]["startsAt"]>().toEqualTypeOf<string>();
  expectTypeOf<ExpandScheduleResult["intervals"][number]["endsAt"]>().toEqualTypeOf<string>();
  expectTypeOf<number>().not.toExtend<ExpandScheduleInput["range"]["from"]>();
  expectTypeOf<number>().not.toExtend<ExpandScheduleInput["range"]["to"]>();
  // @ts-expect-error Public query endpoints are instant strings or Dates, never epoch numbers.
  const _numericFrom: ExpandScheduleInput["range"] = { from: 0, to: "2026-06-09T00:00Z" };
  // @ts-expect-error The end must also be an instant string or Date.
  const _numericTo: ExpandScheduleInput["range"] = { from: "2026-06-08T00:00Z", to: 1 };
  expect(expandSchedule(input)).toEqual({
    intervals: [{ startsAt: "2026-06-08T09:00:00.000Z", endsAt: "2026-06-08T17:00:00.000Z" }],
  });
});
