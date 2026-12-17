# Review checklist

Run through this before handing off a change. It restates the rules in [AGENTS.md](../AGENTS.md) and [the Stack conventions](conventions.md) as questions. A library's own `AGENTS.md` adds rules for that library.

## Correctness

- Does a test name the regression? A bug fix starts from a reproducer that failed before the fix.
- Do the tests assert public results, durable state, boundaries and rollback, rather than internals? Is only the I/O the test doesn't exercise mocked?
- Do concurrency tests use independent database connections and deterministic barriers? A timeout identifies a stalled test; it does not prove a race happened.
- Is tenant scope derived from authenticated server context and included in every identity, query and constraint it touches?
- Are mutable authorization and record state rechecked inside the write transaction? Do durable side effects commit in that transaction, so failure aborts the whole operation?
- Is runtime input validated at the entry point? Do expected refusals use the library's typed error with a stable `UPPER_SNAKE` code (conventions §1), or a `{ status }` result when the outcome is normal flow (conventions §2)?
- Do logged errors and error `details` stay free of secrets, personal data and raw input?

## Compatibility

- Are applied migrations unchanged? Schema changes ship as new migrations.
- For a persisted or public contract change: what happens to old rows, mixed-version callers, rollback and retries?
- Is the public API change intended? Rebuild, run `pnpm api-report`, and review the diff under `api/`.
- Does each release-visible package change have a changeset? Can consumers find upgrade steps for breaking changes in the library documentation?

## Boundaries

- Does each package's public API live in `src/index.ts`, with every public subpath declared in `exports`?
- Do imports cross package boundaries only through `exports`, never through sibling `src` or `dist` files? Is every dependency declared where it is imported?
- Do domain rules stay deterministic and free of platform dependencies, with storage, clocks and I/O behind small interfaces?
- Does runtime code stay free of test support, build tooling, framework integrations and app configuration? Is a new runtime dependency justified and taken from the workspace catalog?
- Does the change reuse the nearest abstraction that owns the same rule, instead of adding a forwarding wrapper or a new option flag?

## Readability

- Strict TypeScript and ESM with type-only imports; `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess` preserved; states modeled as literal unions.
- Clear names, straightforward control flow, focused functions. Comments explain why a constraint exists or why a lock order matters.

## Docs

- Do README examples compile against the current API? `pnpm check:snippets` typechecks every TypeScript block in `libraries/**/README.md` after a build. Use `<!-- snippet:preamble -->` for host stand-ins and keep `<!-- snippet:skip -->` for blocks that are not programs.
- Do docs state requirements for the current release rather than upgrade history? Do consumer-facing docs avoid private repository paths and keep kit-specific implementation notes in the consuming project?

## Checks

`pnpm ready` runs the build, `pnpm check` (format, lint, types, package policy, CI coverage, conventions ratchet), the README snippet check, the dependency graph check, unit tests, the API report check, and `pnpm check:pack`, which packs every published package, runs publint and attw on the tarballs, and compiles every public entry point against them. Run the PostgreSQL suites of any library whose storage you changed. Report the revision and environment you tested. Never edit generated artifacts to hide a failing source change, bypass hooks, or change unrelated files to make a check pass.
