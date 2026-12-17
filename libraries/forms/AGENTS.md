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

# Makerkit Forms coding rules

See [the application workflow](README.md#application-workflow) and [release checks](docs/release-checks.md) for Forms design and invariants. Keep these rules when borrowing code or tooling from Booking.

## 1. Package boundaries

- Core owns deterministic definitions, answer validation, and flow evaluation. It stays independent of storage, clocks, environment, host locale, and UI.
- The Forms service depends on core. PostgreSQL owns SQL, migrations, transaction boundaries, and tenant scoping. Drizzle adapts the application's database and transaction.
- Keep test tooling private and out of runtime packages. Import through package exports. Avoid cross-package relative imports, deep imports, and dependency cycles.
- Keep Makerkit kit wiring, auth, email, and outbox examples in integration documentation. Record the reason for new runtime dependencies and use the workspace catalog.

## 2. Coding conventions

- Use strict TypeScript, ESM, and type-only imports. Keep `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`. Use string literal unions for state. Keep `any` out of public types.
- Use descriptive names and explicit control flow. Put stable domain codes on expected API errors. Avoid including answers, secrets, or database parameters in diagnostics.
- Scope every read and write to its tenant. Keep authorization in the application and validate collector ownership in the store.
- Keep schema changes additive within a major version. Keep applied migrations immutable and review compatibility of each tenant column variant.
- **Readability (founder rule):** code must be easy to understand.
  - Prefer simple, plain code over clever or compact code: no dense one-liners, long chained expressions or nested ternaries.
  - Put a blank line between unrelated statements; one idea per line.
  - Extract a non-obvious block (roughly 5–6+ statements serving one goal) into a small, well-named function that says what it does, so callers read like a list of steps.
  - Comment the _why_ where it isn't obvious (invariants, DST quirks, SQL lock ordering), but don't comment the obvious.
  - The same applies to SQL: one clause per line, named helpers or CTEs for multi-step logic.

## 3. Code simplification pass

After writing or substantially changing code, review the touched paths for readability before handing them off. Preserve behavior during this pass. Prefer a named function where it makes a multi-step operation easier to read. Replace nested ternaries, dense chains, and compact array tricks with straightforward control flow. Annotate public boundary types where the contract would otherwise be hard to see. Keep useful abstractions and comments that explain invariants. Run the relevant checks after simplification.

## 4. Review and verification

- Run `pnpm ready`. Update generated API reports and include a changeset for public package changes.
- Test concurrency and rollback with independent connections to real PostgreSQL. Use barriers for races where ordering matters. Keep core tests deterministic.
- Keep migrations, public contracts, and dependency changes visible in review. Capture architectural tradeoffs in the architecture notes.
