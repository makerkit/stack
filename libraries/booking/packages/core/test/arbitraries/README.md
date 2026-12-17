# Property tests

- Use `assertProperty(fc.property(...))` from `config.ts`; it applies the shared config.
- Default: 1000 runs per property, with a random seed chosen by fast-check.
- `FC_NUM_RUNS=<n>` overrides the run count (positive integer; invalid values throw).
- `FC_SEED=<n>` replays a specific seed. On failure the error reports `seed` and `path`.
- Reproduce a failure from the repository root: `FC_SEED=<seed> pnpm exec vp run --filter @makerkit/booking-core test:unit`.
- Both variables are tracked cache env in `vite.config.ts`, so changing them reruns the tests.
- When CI finds a counterexample, commit it as an `examples` entry in the property (fast-check `examples` parameter) so it stays as a permanent regression.

## Schedule expansion (PRD 05 US005)

- `zones.ts`: `zone` chooses UTC or any of the ten difficult zones in `scheduleZones` (AGENTS §4).
- `transitions.ts`: `transitionInstants(timeZone)` exposes a read-only list of epoch-ms transitions precomputed once per shared zone through `src/internal/temporal.ts`, for UTC years 2020–2030 inclusive. `instantNearTransition(timeZone)` returns UTC strings with milliseconds: 3/4 of choices are within ±48 elapsed hours of a cached transition, and 1/4 explore the full cache-year range. Zones without cached transitions (UTC, Kolkata, Kathmandu and São Paulo) use only that bounded fallback. Other uncached zone names also use the fallback; pass a shared zone for transition bias. No clock or process timezone is involved.
- `wall-times.ts`: `wallTime` generates minute-aligned starts from `00:00` to `23:59`; `ruleInterval` generates strictly increasing wall intervals, including full days and end-only `24:00`. Gap/overlap hours and midnight get extra weight.
- `schedules.ts`: `schedule` generates the definition (`timeZone`, `rules`, `overrides`), with 0–5 rules per weekday and 0–10 unique override dates biased toward that zone's transitions. Overrides contain 0–5 intervals; empty lists represent closures. Overlapping/duplicate rules remain valid. `queryRange(timeZone)` returns `{ from, to }` spanning 1–62 integer **elapsed** days, with a transition-biased start. This avoids exceeding the elapsed range budget across DST.

Compose a matching schedule and query with the test-local generators. This test file belongs in a sibling directory such as `test/availability`:

<!-- snippet:skip imports test-local modules by relative path, which the snippet check cannot resolve -->

```ts
import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";
import { expandSchedule } from "../../src/index.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { queryRange, schedule } from "../arbitraries/schedules.ts";

const request = schedule.chain((definition) =>
  queryRange(definition.timeZone).map((range) => ({ schedule: definition, range })),
);

it("keeps every interval inside the query", () => {
  assertProperty(
    fc.property(request, (input) => {
      for (const interval of expandSchedule(input).intervals) {
        expect(interval.startsAt >= input.range.from).toBe(true);
        expect(interval.endsAt <= input.range.to).toBe(true);
      }
    }),
  );
});
```

## Other generators

| File                | Exports                           | Generates                                                                                             |
| ------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `instants.ts`       | `epochMsArb`                      | Integer epoch milliseconds in UTC years 0001–9999, biased toward the bounds and three DST transitions |
| `instants.ts`       | `offsetArb`                       | UTC offsets in minutes from −14:00 through +14:00 in 15-minute steps                                  |
| `ranges.ts`         | `msRangeOrEmptyArb`, `msRangeArb` | One millisecond range on a small grid of shared endpoints, with or without empty ranges               |
| `ranges.ts`         | `msRangesArb`                     | 0–20 ranges with frequent shared, touching and overlapping endpoints                                  |
| `blocked-ranges.ts` | `blockedRange`, `blockedRanges`   | Nonempty busy bounds around a fixed date; the list holds up to 30, unsorted, duplicates allowed       |
| `booking-rules.ts`  | `bookingRules`                    | Valid slot rules: duration, optional slot interval, buffers, minimum notice and a rolling window      |

All generators use the existing `assertProperty` configuration and fast-check seeds/shrinking; there are no new environment variables. Apia's skipped **2011-12-30** is deliberately outside the 2020–2030 cache and must remain an explicit example in expansion properties/goldens, including nominal-date override interactions. A generator self-test pins this date without broadening the random historical range. The self-tests check generator structure and bias; expansion semantics (N1–N4 and P7–P11) belong to their dedicated stories.
