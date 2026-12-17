# Schedule expansion bounds and performance (PRD 05 US010)

Expansion indexes weekly rules by ISO weekday and overrides by nominal local date
once, then selects each date's intervals with map lookups. No enumerated date
rescans all weekly rules or overrides. Sources retain duplicates and anchors;
only union coverage is merged, and the public wrapper clips and formats it.
This follows ADR-0002, ADR-0012, ADR-0017 and ARCHITECTURE §4.2.

For weekly-rule count `W`, override-date count `O`, total override intervals `J`,
enumerated padded local dates `D`, attempted source projections `S`, and distinct date/wall projections `U`:

- Time: `O(W + O + J + D + U + S log S)`.
- Space: `O(W + O + J + S)`.

These bounds treat supported-length parsing, zone projection, and date arithmetic
as bounded operations. Exact weekday occurrence counts and override replacement counts are checked before
projection. Visited dates have an independent cap using the same `maxIntervals`
limit, so empty dates cannot bypass the work budget. Each distinct wall interval
is projected once per date, including cached null projections; duplicate sources
remain independently owned. Dates are streamed rather than retained. Normalization and
indexes require `O(W + O + J)` storage; source lists, sorting, merged coverage, and
public formatting require `O(S)`. The linear projection term is implicit in the
sort bound (use `S log(max(2, S))` for empty/single-source inputs).

## Limits and executable evidence

`expansion-bounds.test.ts` exercises the synchronous public failure boundary and
the validator/internal source seam:

- Default range: exactly 62 elapsed days; 62 days plus one millisecond fails.
  Configured 366 days succeeds; one millisecond over fails. A day is 86,400,000
  elapsed milliseconds, so a 25-hour local day exceeds `maxRangeDays: 1`.
  Local-date padding does not consume this range allowance.
- Default work limit: 100,000 supplied intervals succeeds; 100,001 fails,
  including intervals outside the query. Weekly plus nested override intervals
  share this cap. Override-date count has its own cap, including closed dates.
- Projection attempts have a separate cap with the same configured value.
  Ten selected padded-date sources succeed at ten and fail at nine before any
  sources are projected. Empty dates also consume a separate visited-date budget. Empty/inverted spring-gap projections still
  consume attempts. No failure returns a partial result.
- Both options require positive safe integers. Malformed options, fractional,
  nonfinite, unsafe, zero, negative, string, and null values fail validation.

Existing validator tests additionally prove oversized arrays are rejected before
reading their elements. Caller errors use `VALIDATION_FAILED` with bounded
`{ reason, value }` details. Limits are guards on defined work units, not a hard
wall-time or heap-size promise.

`packages/core/vite.config.ts` retains the package's 90% line threshold and adds
100% branches **per file** for `validate-expansion.ts`, `project-wall-interval.ts`,
`expand-schedule-ms.ts`, and `expand-schedule.ts`. Benchmarks are separate from
unit/TZ tests and coverage collection.

## Reproduce the measurement

From `packages/core` (dependencies already installed):

```sh
../../node_modules/.bin/vp pack
TZ=UTC ../../node_modules/.bin/vp test bench --run --project 'unit (bench)' test/availability/expand-schedule.bench.ts --reporter verbose
```

Vite+'s installed Vitest 5 creates the `unit (bench)` project automatically.
The benchmark imports the built package through its public export. Build first
so it measures the current implementation. This also avoids source-module getter
overhead from the test module runner. No new dependency or timing assertion is
used. Median comes from the benchmark's latency statistics; p95 is the nearest
rank (190th of 200) of its sorted retained latency samples, measured in milliseconds.

Each case uses America/New_York, seven weekdays with four separate one-hour
windows (08:00, 10:00, 13:00, 15:00), and no overrides. Inputs are prepared before
timing. Each measured invocation includes validation, indexing, padded projection,
sort/merge, clipping, and UTC string formatting. There are 50 untimed warmup
iterations and exactly 200 measured invocations per case, executed sequentially.
The 62-day case uses default options; the 366-day case sets `maxRangeDays: 366`
and retains the default work limit. Both start at `2026-01-12T05:00Z`; endpoints
are respectively `2026-03-15T05:00Z` and `2027-01-13T05:00Z`. These are elapsed
ranges, including DST changes, rather than a fixed count of 24-hour local days.

## Recorded measurement

Measured 2026-11-16, without coverage instrumentation:

- Runtime: Node v26.13.1, V8 14.6.202.34-node.40, ICU 78.3, tzdata 2026e.
- Toolchain: Vite+ 1.6.0, bundled Vitest 5.1.0.
- Hardware exposed by the sandbox: ARM64, Apple CPU vendor, seven logical CPUs,
  one thread per core; CPU model is not exposed (`node:os` reports `unknown`).
- OS: Linux 7.0.0-43-generic. Measurements reflect this shared sandbox and its
  scheduler/GC variability; the underlying physical host model is unknown.

| Elapsed query           | Padded dates | Attempted projections | Measured samples | Median (ms) | p95 (ms) |
| ----------------------- | -----------: | --------------------: | ---------------: | ----------: | -------: |
| 62 days × four windows  |           65 |                   260 |              200 |      1.8831 |   3.2672 |
| 366 days × four windows |          369 |                 1,476 |              200 |     11.0906 |  14.7728 |

These observations characterize schedule expansion on this runtime and hardware.
The roadmap's full-engine **<20 ms** target remains PRD 06's validation target;
these measurements do not establish slot-generation or full-engine performance.

## Adversarial-review measurement

The same built-entry benchmarks were rerun with 50 warmups and 200 samples on
2026-11-16. Baseline uses the original availability/slot modules. Other agents
were editing time primitives during review, and shared sandbox load varies;
these numbers are observational rather than an isolated comparison.

| Workload                    | Before median (ms) | After median (ms) |
| --------------------------- | -----------------: | ----------------: |
| 62-day expansion            |             2.1720 |            2.2710 |
| 366-day expansion           |            13.4172 |           14.1004 |
| Full 62-day slot generation |             3.3430 |            3.7290 |

These ordinary workloads have modest overhead from preflight accounting and
projection caching. Adversarial probes now reject 11,200 over-budget rules in
4 ms and expand 99,999 duplicate rules in 63 ms. Empty-schedule generation with
a 2,147,483,647-minute duration takes 15 ms; request validation takes 1 ms.
These probe observations are cold single invocations, not benchmark medians.
Regression tests enforce generous one-second bounds and check projection counts.
