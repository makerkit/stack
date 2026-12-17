# Working on this SDK

Code is the source of truth. Read the entry point, its callers, and the nearest behavior test before changing it. This file records invariants and where to verify them. Keep package-specific rules next to the package they govern.

## Boundaries

- Put the public API in each package's `src/index.ts` and declare every public subpath in its manifest. Cross package boundaries through `exports`, never through sibling source or dist files. Declare dependencies where they are imported.
- Keep domain rules deterministic and free of platform dependencies. Keep storage, clocks, and I/O behind the smallest useful interfaces. Name which layer owns each invariant before adding a port or adapter.
- Runtime packages never import test support, build tooling, framework integrations, or app configuration. Document why a new runtime dependency belongs in the consuming package and use the workspace catalog for shared versions.
- Reuse the nearest working abstraction when it owns the same rule. Remove a wrapper that only forwards arguments. Design the public call site before adding option flags, hooks, or new exports.

## Code

- Write strict TypeScript and ESM with type-only imports. Preserve `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`. Model states as literal unions and make invalid combinations unrepresentable where practical.
- Prefer clear names and straightforward control flow. Separate unrelated steps, keep functions focused, and extract a block only when its name explains a durable idea. Comment why a constraint exists or why a lock order matters.
- Validate runtime input at entry points. Use stable codes for expected refusals. Keep secrets, personal data, and raw inputs out of logged errors.
- When a package stores tenant data, derive scope from authenticated server context and include it in every relevant identity, query, and constraint. Recheck mutable authorization and record state in the write transaction. Persist durable side effects in that transaction and let failure abort the whole operation.
- Keep applied migrations immutable. Check old rows, mixed-version callers, rollback, and retry semantics when changing a persisted or public contract.

## Build and verify

- Use the package manager and Node version in `package.json` and `.node-version`. Install with `pnpm install --frozen-lockfile`.
- `pnpm build:library` packages runtime code and declarations with `vp pack`. `pnpm check` checks formatting, lint, and types. `pnpm test:library` runs package unit tests. `pnpm ready` also checks generated API reports and exercises an isolated packed consumer.
- `vp <name>` runs a built-in command. `vp run <name>` runs a project script or task. Use `pnpm exec vp` outside scripts. The installed Vite+ docs are under `node_modules/vite-plus/docs/`.
- Write a test when you can name the regression. Start a bug fix with a failing reproducer. Assert public results, durable state, boundaries, and rollback. Mock only the I/O the test is not designed to exercise.
- Use independent database connections and deterministic barriers for concurrency tests. Timeouts identify a stalled test. They do not prove a race took place. Keep checks tied to the revision and environment actually tested.
- Review for correctness, readability, and compatibility before delivery. Refresh public declarations with `pnpm api-report` after a build and add a changeset for a release-visible package change. Read [the review guide](../../docs/review.md) for the final check.

Do not edit generated artifacts to conceal a failing source change, bypass hooks, or change unrelated files to make a check pass.
