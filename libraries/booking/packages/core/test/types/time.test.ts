import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import type {
  Instant,
  InstantInput,
  Interval,
  PlainDateString,
  TimeZone,
  WallTime,
  WallTimeInterval,
} from "../../src/types/time.ts";

describe("time value types", () => {
  it("keeps time aliases as plain strings and permits Date inputs only", () => {
    expectTypeOf<Interval["startsAt"]>().toEqualTypeOf<Instant>();
    expectTypeOf<Interval["endsAt"]>().toEqualTypeOf<Instant>();
    expectTypeOf<WallTimeInterval>().toEqualTypeOf<{ start: WallTime; end: WallTime }>();
    expectTypeOf<string>().toExtend<Instant>();
    expectTypeOf<string>().toExtend<InstantInput>();
    expectTypeOf<string>().toExtend<PlainDateString>();
    expectTypeOf<string>().toExtend<WallTime>();
    expectTypeOf<string>().toExtend<TimeZone>();

    const date = new Date("2026-12-01T09:00:00.000Z");
    const input: InstantInput = date;
    expectTypeOf<Date>().toExtend<InstantInput>();
    // @ts-expect-error Date is accepted on input, never as an Instant output.
    const _instant: Instant = date;

    expect(input).toBe(date);
  });
});
