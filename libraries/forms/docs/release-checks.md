# Forms release checks

## Supported surfaces

The [package map](../README.md#application-workflow) lists the public entry points. Use only package exports. The generated reports under each package's `api/` directory record its TypeScript signatures. Review changes to those reports alongside a changeset and migration notes for any breaking change. Upgrade all Forms packages together to the same Stack release.

- Core evaluates definitions in memory. The respondent client and its `/authoring` entry use standard web APIs. Neither requires PostgreSQL or a UI framework.
- The service exposes tenant and collector clients. Its `/http` entry handles Web Requests and Responses. Keep stores, receipt keys and acceptance policies on the server.
- Use PostgreSQL 16 or later with node-postgres, postgres.js or Drizzle. The single-response and capacity policies require READ COMMITTED. PGlite is for single-session tests.
- The Yjs adapter accepts an application-owned Y.Doc. Only the Cloudflare room entry requires Workers with SQLite Durable Objects. Import its `/client` entry from browser code.
- The packages ship ESM. Supported Node lines are 22.18+, 24.11+ and 26+ as specified by the manifests. Run release checks on the Node major in Stack's `.node-version`.

## Compatibility checks

Preserve flat (v1) and stepped (v2) definitions, including the evaluation rules of a draft's pinned revision. Deploy readers and registered extension versions before publishing definitions that need them. Keep earlier versions available while their revisions can still be read or resumed.

Never rewrite applied migrations. Exercise fresh installs and upgrades, including tenant column variants and custom schemas. Preserve existing receipt fingerprints and retry windows. Verify a replay after a deployment, rollback of a joined transaction and erasure before retry. A migration that changes what old binaries can read needs explicit rollout and rollback instructions.

## Verification

Run `pnpm ready` at the Stack root. Its pack check compiles every exported subpath from isolated tarballs with declared dependencies and peers. From `libraries/forms`, run the following with `STACK_TEST_DATABASE_URL` pointing to a disposable PostgreSQL database.

```sh
pnpm ready
pnpm --filter @makerkit/forms-drizzle test:integration
FORMS_CHECK_LOAD_BUDGETS=1 pnpm --filter @makerkit/forms-drizzle run test:load --reporter=verbose
pnpm test:consumer
pnpm --filter @makerkit/forms-yjs-cloudflare test:runtime
pnpm --filter @makerkit/forms-yjs-cloudflare test:publish
```

The packed consumer runs the collection path against PostgreSQL and PGlite. It drops a save before delivery, reloads an opt-in journal, looks up the missing receipt and submits the retained command through Fetch. It navigates the recovered session using server previews, recalls the first answer, checks the signed finalization and verifies that exactly one entry appears in the collector's history. The room tests exercise real WebSockets and SQLite in local workerd, including restart, reconnect, generation rollover and publication after further edits. A local run does not establish deployed network latency or capacity.

## Load baseline

The load suite verifies results and reports timings. Compare runs on the same machine with the same database placement. The table records one local run on Node 24.22.3 and PostgreSQL 18 on loopback with a 16-connection pool. The baseline records observed latency. The separate CI ceilings catch large regressions on shared runners. Set `FORMS_CHECK_LOAD_BUDGETS=1` to enforce them locally.

| Workload                                                            | Sample                          | Observed p95 | CI ceiling |
| ------------------------------------------------------------------- | ------------------------------- | ------------ | ---------- |
| Final validation of 50 rows with ten required numeric answers each  | 500 evaluations                 | 0.42 ms      | 10 ms      |
| Finalize with four attempts per respondent                          | 512 attempts, 128 commits       | 24.2 ms      | 500 ms     |
| Revision funnel over 25,000 finalized submissions                   | 64 reads                        | 96.6 ms      | 2,500 ms   |
| Sort 25,000 rows by a tied text answer and return 25 projected rows | 32 reads                        | 214.4 ms     | 2,500 ms   |
| Compete for 32 slots after 25,000 collectors                        | 256 attempts, 32 new collectors | 35.9 ms      | 1,000 ms   |

The evaluation measurement excludes definition parsing. The database measurements include pool and transaction work. Retry throughput counts attempts, including replays. For changes to limits or query plans, record the input shape, success counts and latency distribution alongside this baseline.

For the 100-step limit, a local Node 24.22.3 run on macOS arm64 traversed 100 steps with one answered, required numeric question per step. After one warm-up traversal, all 1,000 calls to `journey.next()` across ten traversals reached the expected screen or end. In local evaluation mode the median was 0.138 ms, p95 was 0.245 ms and p99 was 0.359 ms. These timings exclude initialization, transport and rendering.

## Rollout and recovery

1. Use `migrateForms` for the single `0001_init` installation, which includes lifecycle state and completion tracking. For an untracked preview, follow the [preview upgrade instructions](../packages/postgres/README.md#version-1-installation). The integration suite pins the v1 checksum for each tenant column type and verifies that populated preview upgrades preserve drafts and unknown historical completion times on PostgreSQL 16, 17 and 18.
2. Upgrade writers before enabling archive, collection windows or draft migration. Earlier writers lack those checks. Keep acceptance closed on affected revisions if reverting application code. Keep the database migrations in place and use a compatible writer. Permanent purge requires explicit authorization and a separate backup for recovery.
3. Deploy evaluators, registered field versions and collaboration rooms before publishing new expressions or opting into versioned connections. Keep older extensions available for pinned revisions. A change to an extension's normalization semantics needs its own extension version.
4. Keep local persistence opt-in. Author snapshots store the entire Yjs document. Respondent journals retain unsaved edits and optionally the ordinary save patch. Scope storage to the authorized identity and attempt. Expire unattended records outside the library. Treat a missing receipt as uncertain and an erased receipt as terminal.
5. Test review queries against representative production distributions before choosing indexes. Signed review cursors bind the selection and filters to a versioned row. A changed anchor requires restarting the live query. Use the export snapshot for a consistent multi-stream extract.
