# Full slot-generation performance (PRD 06 US014)

This benchmark measures one complete synchronous `generateSlots` call: input and
limit validation, rolling-window calculation, schedule expansion, candidate
enumeration/deduplication, stored and external busy normalization, all rejection
predicates, and UTC output formatting. Fixture creation, sanity checks, module
loading, and reporting are outside the timed callback. Coverage is disabled.
ADR-0005/0006 and ARCHITECTURE §4.3 govern the measured behavior; correctness,
S1, and C/N cases remain covered by the separate unit/property suites.

## Workload and method

- Exactly 62 elapsed days: `2026-01-12T05:00:00.000Z` through
  `2026-03-15T05:00:00.000Z`, including the New York spring DST transition.
- America/New_York, seven weekdays, four separate one-hour windows per local day:
  08:00–09:00, 10:00–11:00, 13:00–14:00, and 15:00–16:00; no overrides.
- Duration and grid interval are both 15 minutes; candidate buffers are five
  minutes before/after, notice is 60 minutes, and the rolling window is 62 days.
  Fixed `now` equals query start. Default work caps apply.
- 500 fixed 15-minute busy ranges, split into 250 stored and 250 external entries.
  There are eight ranges per elapsed day for the first 62 days and four more on
  the following day. Bounds use elapsed offsets from the query start, at hours
  8, 10, 13, and 15, with minute offsets 0 and 30. They deliberately remain fixed
  across DST. Both snapshots are reversed so each invocation must sort them.
- Untimed sanity checks establish 992 slots without busy ranges and a nonempty,
  reduced result with busy ranges (84 slots in this run).
- 50 warmup iterations, followed by exactly 200 measured invocations. The
  benchmark reports the latency median and nearest-rank p95 (190th of 200 sorted
  retained samples), in milliseconds. A sample-count assertion guards the method;
  latency has no pass/fail assertion. `<20 ms` is a soft median target.

## Reproduction

From `packages/core`, with dependencies already installed:

```sh
../../node_modules/.bin/vp pack src/slots/generate-slots.ts --no-config --format esm --platform neutral --deps.never-bundle temporal-polyfill --out-dir dist/slot-bench
TZ=UTC ../../node_modules/.bin/vp test bench --run --project 'unit (bench)' test/slots/generate-slots.bench.ts --coverage.enabled=false --reporter verbose
```

Outside the restricted task-runner sandbox, `vp run bench:slots` runs these same
commands through the task in `packages/core/vite.config.ts`. Task caching is
disabled so measurements execute afresh. Vitest creates `unit (bench)` from the
existing unit project; the benchmark is excluded from unit/TZ `.test.ts` runs.

The benchmark imports a built module entry from the ignored `dist/slot-bench`
directory. This avoids source-module instrumentation overhead and does not add
a package export or change the production build. US015 must switch it to the
built public root export and rerun it after publishing `generateSlots` there.

## Recorded measurement

Measured 2026-11-16, without coverage instrumentation:

- Vite+ 1.6.0; bundled Vitest 5.1.0.
- Node v26.13.1; V8 14.6.202.34-node.40; ICU 78.3; tzdata 2026e.
- Linux 7.0.0-43-generic, ARM64, seven logical CPUs. `node:os` reports CPU model
  `unknown`; the physical host model is unavailable.

| Measured invocations | Median (ms) | p95 (ms) | Median target | Result |
| -------------------: | ----------: | -------: | ------------- | ------ |
|                  200 |      3.6665 |   6.4445 | `<20 ms`      | Below  |

The full engine meets the soft median target on this shared sandbox runtime.
Scheduler contention, JIT, and garbage collection affect observations; this is
a measurement rather than a latency guarantee for other machines or workloads.

## Conflict lookup and costs

For supplied stored count `B` and external count `E`, validation traverses both
snapshots once. `prepareBlockedRanges` copies, sorts, and merges each snapshot
once per generator invocation: `O(B log(max(2, B)) + E log(max(2, E)))` time and
`O(B + E)` space. These costs are included in the measurement; prepared busy
state is never cached outside the timed callback.

Merged ranges have increasing end bounds. `findBlockedConflict` binary-searches
for the first range whose end exceeds the candidate's buffered start, then
tests its start against the candidate's buffered end. `findExternalBusyConflict`
uses the same index. For `C` candidates this is at most
`O(C × (log(max(2, B)) + log(max(2, E))))`, rather than scanning all busy entries
for each candidate. Stored conflicts can short-circuit external lookup.
Availability containment also uses binary search over merged availability.
Half-open touching bounds remain nonconflicting; historical buffers are never
recomputed. Source projection/sorting costs are described in the adjacent
`../availability/PERFORMANCE.md`; candidate sorting adds `O(C log(max(2, C)))`
and accepted-slot formatting is linear in output count. The benchmark includes
all these stages, with no engine changes required for indexed lookup.

## Review hardening

Duration lookahead advances in one-date chunks only while coverage is contiguous
across the query end. A gap stops further projection. Query days retain the
62-day default; supplied intervals, exact attempted projections, and visited dates
have separate caps using the unchanged 100,000 default. Empty dates consume work.
Rejection diagnosis reuses generation's availability, grids, and normalized busy
ranges rather than expanding again. `review-regressions.test.ts` exercises the
DB-legal 2,147,483,647-minute duration with empty and gapped weekly schedules,
plus cumulative chunk budgets. The S1 property covers weekly rules, overrides,
multi-day durations and lookahead through DST and midnight transitions.
