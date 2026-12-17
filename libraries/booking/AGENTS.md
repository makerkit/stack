<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

# `@makerkit/booking`: rules for coding agents

These rules apply to every human and AI agent working in this repository. Use the [Booking guide](README.md) and the [architecture decisions](docs/adr/) for the public contract and design constraints.

If a task appears to need a change to an Accepted ADR, a public contract or the DB schema beyond additive changes: **stop, and write an ADR proposal**. Do not improvise an abstraction.

## 1. Package ownership

| Package                                                                                                | Path                                    | Owner role             | May depend on                                                                                                                                                                                   | Must never import                                                                                                            |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `@makerkit/booking-core`                                                                               | `packages/core`                         | Domain / Engine owner  | `temporal-polyfill`, `@makerkit/stack-kit` (root entry)                                                                                                                                         | any `@makerkit/booking*` package, `drizzle-orm`, `pg`, `node:*`, `process`, `Buffer`, React, HTTP frameworks, auth libraries |
| `@makerkit/booking`                                                                                    | `packages/booking`                      | API / Services owner   | `@makerkit/booking-core`, `@standard-schema/spec` (types only)                                                                                                                                  | adapters, `drizzle-orm`, `@makerkit/booking-testing`                                                                         |
| `@makerkit/booking-postgres` + `@makerkit/booking-drizzle` (wrapper; may depend on `booking-postgres`) | `packages/postgres`, `packages/drizzle` | Persistence owner      | `kysely`, `@makerkit/stack-kit`; peers `@makerkit/booking`, optional `pg` and `@electric-sql/pglite` (postgres `./testing`), `drizzle-orm` (drizzle); devDependency `@makerkit/booking-testing` | internals of `booking` (only its public `exports` and `./adapter`)                                                           |
| `@makerkit/booking-testing` (private)                                                                  | `packages/testing`                      | QA / Conformance owner | `@makerkit/booking-core`, `fast-check`; peers `@makerkit/booking` and `vite-plus`; optional peers `pg` and `@types/pg` (`./integration` only)                                                   | adapters                                                                                                                     |
| `tools/*` (private)                                                                                    | `tools/`                                | Architecture           | anything                                                                                                                                                                                        | must not be imported by any `packages/*`                                                                                     |
| Kit guides and reference code (Makerkit docs, plus a private CI test app per kit)                      | docs and test apps                      | Kit owner              | public `@makerkit/booking` API plus one adapter                                                                                                                                                 | engine internals, direct writes to `booking.*` tables                                                                        |

The **Architecture owner**, which is the founder or a lead, approves:

- ADRs
- public API report diffs
- migration files
- new packages
- new dependencies

Agents are assigned **one package per task**. A task that changes more than one package has to say so explicitly in its brief.

## 2. Dependency rules

- **General-purpose packages.** `packages/*` must never contain Makerkit-specific code or concepts: kit accounts, kit permissions, kit auth helpers or kit paths. Kit mappings belong in the docs guides only (ARCHITECTURE §12, principle 9).

- Dependencies flow `core ← booking ← adapters / integrations`, with no exceptions. There are no cycles, including through devDependencies: `core` and `booking` must not devDepend on `testing`.
- **Import only through package `exports`.** There are no deep imports (`@makerkit/booking/src/...`) and no relative imports across package boundaries.
- New runtime dependencies need an architecture-approved justification: size, maintenance status and license. `booking-core` stays at one runtime dependency.
- Versions go through the workspace `catalog:`. Use `vp add`, not hand-edited version strings.
- Enforcement is done by oxlint `no-restricted-imports`, `import/no-cycle` and `tools/check-deps`. Never disable these rules inline.

## 3. Coding conventions

- **TypeScript:** strict mode with `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`. ESM only. `import type` for types. No `any` in public types. No enums: use string-literal unions plus `as const` objects.
- **Public API shape:**
  - Every method is `async` and takes `(input, options?)`.
  - Pure core helpers, including `expandSchedule(input, options?)`, are synchronous (PRD 05 DEC001).
  - Return objects, never bare arrays or primitives.
  - Plural shapes wherever a "one" could become "many": `allocations`, `resourceIds`, `attendees`, `assignments`.
- **Time:**
  - Instants are ISO 8601 strings. Outputs are UTC `Z` strings with milliseconds.
  - Local dates are `"YYYY-MM-DD"` and wall-clock times are `"HH:MM"`, with `"24:00"` allowed only as an end time.
  - Durations are integer `…Minutes` fields.
  - Intervals are half-open `[start, end)`.
  - **No Temporal or `Date` objects appear in public output types.** Temporal is internal only, imported from `temporal-polyfill` as a ponyfill.
- **Determinism:**
  - `core` never reads the clock, environment, locale or process timezone.
  - `now` is always a parameter. The service layer obtains it from the injected `clock`.
- **Errors:**
  - Throw `BookingError` with a code from the documented union, never bare `Error` across a public boundary.
  - Map adapter and DB errors at the adapter boundary. `23P01` becomes `SLOT_UNAVAILABLE`.
- **SQL:**
  - Never use `ON CONFLICT DO NOTHING` on allocations, because it swallows exclusion violations.
  - Insert allocations sorted by `resource_id`, inside a savepoint.
  - Always use overlap predicates (`&&`), never containment, when querying time windows.
  - Every query is tenant-scoped.
- **Migrations:**
  - Plain SQL files in `packages/postgres/migrations/NNNN_name.sql`.
  - Additive only: no drops, renames or type narrowing within a major.
  - Applied migrations are immutable, and checksums are enforced.
- **Formatting and linting:** `vp check` must pass. Do not add Prettier, ESLint, `tsx` or `ts-node`.
- **Readability (founder rule):** code must be easy to understand.
  - Prefer simple, plain code over clever or compact code: no dense one-liners, long chained expressions or nested ternaries.
  - Put a blank line between unrelated statements; one idea per line.
  - Extract a non-obvious block (roughly 5–6+ statements serving one goal) into a small, well-named function that says what it does, so callers read like a list of steps.
  - Comment the _why_ where it isn't obvious (invariants, DST quirks, SQL lock ordering), but don't comment the obvious.
  - The same applies to SQL: one clause per line, named helpers or CTEs for multi-step logic.

## 4. Testing expectations

- **Unit tests (`core`):**
  - Pure and fast.
  - Must pass under `TZ=UTC`, `TZ=America/Los_Angeles` and `TZ=Asia/Kolkata` (the `test:tz` task).
  - Use fixed `now` values and fixed dates. Never use relative "today" dates.
- **Property tests** (fast-check) are required for:
  - interval algebra
  - `expandSchedule`
  - `generateSlots`
  - the S1 "list ⇔ create" invariant

  Use the shared zone list: Kolkata, Kathmandu, Lord_Howe, Chatham, Apia, Santiago, São Paulo, London, New York, Sydney.

- **Golden fixtures:** any change to a committed golden output requires a changeset entry that explains the behavioural change. Never regenerate goldens to make a test pass.
- **Integration tests (`postgres`, `drizzle`):**
  - Run against **real PostgreSQL** (the docker compose service or the CI service), on versions 14, 16 and 18.
  - PGlite is allowed only for non-concurrent constraint and error-mapping tests, **never for race tests**.
- **Race tests:**
  - Use N separate pool connections and a barrier.
  - Assert exactly one winner and that every loser gets `SLOT_UNAVAILABLE`.
  - Repeat at least 200 times in CI.
- **Conformance:** every adapter, including `memory`, passes `@makerkit/booking-testing`'s conformance suite.
- **Coverage:** 100% branch coverage on `core` scheduling modules. At least 90% line coverage elsewhere. Every bug fix needs a regression test.

## 5. API compatibility requirements

- The public surface is each package's `exports` plus the generated `.d.ts`. Committed API reports (`*.api.md`) must be updated in the same PR, and any diff needs architecture approval.
- **Non-breaking (minor) changes:**
  - new optional input fields
  - new output fields
  - new methods, error codes or subpath exports
  - new tables, nullable or defaulted columns, and indexes
- **Breaking (major) changes:**
  - removing or renaming anything
  - making an optional input required
  - narrowing an input type
  - changing output formats or the semantics of a golden fixture
  - widening `BookingStatus`
  - adding a required method to the adapter contract
  - destructive migrations
- Every PR that touches a published package includes a changeset (`patch` / `minor` / `major`) with a user-facing note.
- Deprecate before removing: mark with `@deprecated` for at least one minor release, and document the replacement.

## 6. Agent responsibilities and parallelization

**Workstreams and their dependencies**

| Workstream                                                                                                                           | Can start                      | Blocked by           | Runs in parallel with |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ | -------------------- | --------------------- |
| W0 Repo foundation (Phase 1, items 1–3, 6, 10)                                                                                       | immediately                    | —                    | W1, W2                |
| W1 Research and test extraction: transcribe C-cases into pending test files (`it.todo` plus fixture JSON)                            | immediately                    | —                    | all                   |
| W2 Spikes: real-PG race spike, Supabase gate, [U] tooling checks                                                                     | immediately                    | —                    | all                   |
| W3 Contracts: core types, errors, adapter interfaces, API report baseline (Architecture owner only)                                  | after W0 skeletons             | W0                   | W1, W2                |
| W4 Engine: time primitives → interval algebra → `expandSchedule` → `generateSlots` (one agent per module after the types are frozen) | after W3                       | W3                   | W5a, W6               |
| W5a Persistence foundations: SQL migration, migrator, CLI, schema snapshot test                                                      | after W3 + W2                  | W2 race spike result | W4                    |
| W5b Write path and services: `booking` services, postgres adapter + drizzle wrapper write path, memory adapter                       | after W4 `generateSlots` + W5a | W4, W5a              | W6                    |
| W6 Conformance and concurrency tests: suite skeleton and race harness                                                                | after W3                       | W3                   | W4, W5                |
| W7 Docs and examples                                                                                                                 | after the API freeze (Phase 4) | W5b                  | —                     |

**Ownership rules that prevent incompatible abstractions**

- Only the Architecture owner edits:
  - `packages/core/src/types/**`
  - `packages/booking/src/adapter/**` (the contract)
  - error codes
  - `docs/adr/**`
  - migrations, including the `booking.execute_command` SQL function (ADR-0015)
  - API reports

  Other agents propose changes in their PR description.

- One agent per module. Agents working in parallel never edit the same file. Shared helpers go through the module owner.
- Each agent's brief must include:
  - the package
  - the module
  - the ADRs and invariants it touches
  - the C/N test cases it must make pass
- Agents must not introduce:
  - new abstractions such as generic repositories, plugin systems or event buses
  - new dependencies
  - new public exports

  unless the brief explicitly asks for them.

- When the spec is ambiguous, write the question into the PR and choose the behaviour documented in the Booking guide and accepted ADRs. Never silently pick a different one.

## 7. Definition of done

A task is done only when all of the following hold:

- [ ] `vp check` passes, and so do `vp run -r test:unit`, `test:tz` (core) and `test:integration` (postgres/drizzle, when touched).
- [ ] The required invariant, property and conformance tests exist and pass. Coverage thresholds are met.
- [ ] No boundary violations (lint plus `tools/check-deps`).
- [ ] API report changes, if any, are approved. A changeset is included for any published package.
- [ ] Migrations, if any, are additive, carry a checksum, and are covered by the upgrade test.
- [ ] Public docs and TSDoc are updated for any user-visible behaviour.
- [ ] The PR description lists the ADRs and invariants touched and any open questions.
- [ ] Nothing speculative was added beyond the brief's scope.
