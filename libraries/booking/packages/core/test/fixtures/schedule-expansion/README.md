# Canonical schedule expansion fixtures

These ten reviewed input/output records pin the synchronous public `expandSchedule`
contract (PRD 05 US009; ADR-0002, ADR-0012 and ADR-0017). Expected endpoints are literal
UTC `Z` strings with milliseconds; intervals are sorted, merged and clipped to the
half-open query. Expected output was written from the specified wall-time mappings,
not captured from expansion. The golden test compares both objects and exact JSON
serialization under all existing projects: UTC, America/Los_Angeles and Asia/Kolkata
(EC023). The existing TZ matrix test verifies each project's process zone.

## Fixture format

Each JSON file holds one record. `test/availability/expand-schedule.golden.test.ts` reads
every `.json` file in this directory and fails unless it finds exactly ten.

| Field        | Content                                                                   |
| ------------ | ------------------------------------------------------------------------- |
| `provenance` | The case labels the fixture illustrates, such as `["C1", "I10"]`          |
| `input`      | The `expandSchedule` argument: `{ schedule, range }`                      |
| `expected`   | The exact result: `{ intervals }` with UTC `Z` endpoints and milliseconds |

To add a fixture, add the file, add its row to the table below and update the count in the
golden test. Run the golden test from `packages/core` under each process zone:

```sh
TZ=UTC pnpm exec vp test run --project unit test/availability/expand-schedule.golden.test.ts
TZ=America/Los_Angeles pnpm exec vp test run --project unit-tz-la test/availability/expand-schedule.golden.test.ts
TZ=Asia/Kolkata pnpm exec vp test run --project unit-tz-kolkata test/availability/expand-schedule.golden.test.ts
```

## Case labels

The PRDs and numbered ADRs are planning documents that are not part of
this repository. The case labels are kept as stable identifiers.

| Fixture                      | Cases           | Expected behavior and adaptations                                                                                                                                                   |
| ---------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `weekly-hours.json`          | C1, I10         | Fixed 2023 dates; Sunday is closed, then New York weekdays are 14:00–22:00Z after fall-back. Query narrowed to the first two weekdays.                                              |
| `replacement.json`           | C6              | June 13 custom hours replace weekly hours; June 14 retains weekly hours.                                                                                                            |
| `closure.json`               | C7, D3          | Empty override intervals replace the source's equal-endpoint closure shorthand; the following date stays open.                                                                      |
| `clipping.json`              | C8, D4, EC018   | London override is clipped to the query. Authored millisecond query endpoints strengthen the original 10:00–10:30Z example.                                                         |
| `utc-midnight-crossing.json` | C9              | New York June 13 override intersects a June 14 UTC query, retaining nominal local-date selection.                                                                                   |
| `overnight-merge.json`       | C10, D2         | Adjacent dates merge into two 90-minute intervals; exact end-only `24:00` replaces `23:59`, with no fit tolerance or slot assertions.                                               |
| `spring-gap.json`            | N1, EC010–EC011 | New York 02:30–04:00 shifts its start to 03:30; 02:10–02:40 shifts both endpoints. These overlap and merge to 07:10–08:00Z. Equal and inverted mapped intervals contribute nothing. |
| `fall-overlap.json`          | N2, EC012       | Ambiguous 01:10–01:40 chooses the earlier occurrence (05:10–05:40Z); later 02:00–03:00 remains a separate interval after the offset change.                                         |
| `midnight-transition.json`   | N4, EC014       | Santiago Saturday `24:00` reaches Sunday's actual 01:00 start of day; the next rule shifts its missing 00:00 to 01:00 and merges with it.                                           |
| `apia-skipped-date.json`     | N3/N4, EC015    | Full skipped December 30 collapses; its partial 09:00–10:00 shifts forward a day and survives December 31's closure. Overrides replace by nominal date before projection.           |

## Review policy

Committed expected-output changes require behavioral review and a changeset that
explains the user-visible behavioral change. Investigate failures, including zone
data differences, against the PRD decisions and ADRs before editing expectations.
Never regenerate goldens merely to make a test pass. There is no regeneration
script; review input and expected UTC mappings together.
