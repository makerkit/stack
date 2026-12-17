# Canonical slot fixtures

These 23 curated scenarios pin PRD 06 US013 and P19 under the existing `unit`,
`unit-tz-la` and `unit-tz-kolkata` projects. Every project reads the same JSON
expectations. The TZ test compares `JSON.stringify` bytes, including field order,
UTC milliseconds, rejection details and grouping multiplicity. It also checks
that the actual process TZ matches the project's injected zone and pins both
fall-back offsets through `toLocalParts`.

Fixed dates and reduced windows keep the
fixtures readable. N-cases and presentation examples are authored from our
contracts. `provenance` labels the applicable C/N cases, divergences and
invariants; a label identifies the behavior illustrated, not exhaustive coverage
of every subcase in that inventory entry.

| Fixtures                                                     | Contract pinned                                                                         |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| overlapping-source-grids, query-clipping                     | C22/C24, D1: original source anchors survive merging and start-only query clipping      |
| stored-buffer-conflict, external-buffer-conflict             | C28/C29, D1: candidate buffers are additive; accepted starts are 08:00Z and 10:00Z      |
| historical-buffer-touching                                   | C30/C31/C37: stored bounds are authoritative; half-open touching is allowed             |
| notice-retains-anchor                                        | C19/C32, D1: a 13-hour notice removes starts without reanchoring                        |
| schedule-zone-window                                         | C34, D6: zero rolling days ends at schedule-local midnight; notice equality is accepted |
| exact-midnight-fit                                           | C26/C41, D2: weekly 23:00–24:00 booking fits exactly, without tolerance                 |
| new-york-spring/fall, london-spring/fall, sydney-spring/fall | N1/N2: elapsed stepping skips gaps and preserves repeated-hour instants                 |
| lord-howe-fall, kathmandu, chatham                           | N3: half-hour transitions and quarter-hour offsets                                      |
| apia-skipped-date                                            | N3: a partial nominal skipped-date override projects compatibly to the following date   |
| santiago-midnight                                            | N4: 24:00 resolves to the next day's actual start at 01:00                              |
| off-grid-request, duration-mismatch                          | C38/S1: expected rejection is data; mismatched explicit duration throws                 |
| empty-busy-invalid                                           | C37, D5: zero-length busy is invalid input                                              |
| group-repeated-and-cross-midnight                            | N2/P17: stable UTC order, duplicates, repeated hours and complete cross-midnight slots  |

C27 and C35 are absent inventory IDs, not missing tests. C36 is deferred RANGE
booking-window behavior. C39's concurrent-write assertion (D7) and N5 require
later service/persistence integration coverage with real PostgreSQL; these pure
fixtures make no reservation or concurrency claim.

Expectations were authored independently using UTC endpoint arithmetic and known
offsets, not captured from engine output. Tests deeply freeze inputs and check
repeatability without mutation. Expected errors pin `code` and `details`, not
human-readable messages or stack traces. The loader in
`test/slots/slot-golden-fixtures.ts` imports `generateSlots`,
`validateBookingRequest` and `groupSlotsByDay` from their source modules.

The PRDs are planning documents that are not part of
this repository. The case labels are kept as stable identifiers.

## Fixture format

Each JSON file holds one scenario. The golden test fails unless it finds exactly
23 files.

| Field        | Content                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `provenance` | The case labels the fixture illustrates, such as `["C26", "C41", "D2"]`                            |
| `notes`      | How the expectation was authored                                                                   |
| `operation`  | `generate` (`generateSlots`), `validate` (`validateBookingRequest`) or `group` (`groupSlotsByDay`) |
| `input`      | The argument of that function                                                                      |
| `expected`   | The exact return value, or `{ "error": { "code", "details" } }` when the call must throw           |

To add a fixture, add the file, add it to the table above and update the count
in `test/slots/generate-slots.golden.test.ts`.

Run from `packages/core`:

```sh
TZ=UTC pnpm exec vp test run --project unit test/slots/generate-slots.golden.test.ts test/timezone/slot-generation.test.ts
TZ=America/Los_Angeles pnpm exec vp test run --project unit-tz-la test/slots/generate-slots.golden.test.ts test/timezone/slot-generation.test.ts
TZ=Asia/Kolkata pnpm exec vp test run --project unit-tz-kolkata test/slots/generate-slots.golden.test.ts test/timezone/slot-generation.test.ts
```

Review changes to expectations as behavioral changes. Never regenerate goldens
merely to make a test pass; explain intentional changes in a user-facing changeset.
