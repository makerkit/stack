# Makerkit Limits workspace

![MakerKit Limits · @makerkit/limits](../../docs/artwork/limits/limits-wide.svg)

[`@makerkit/limits`](packages/limits/README.md) enforces numeric caps on existing counters or its own PostgreSQL ledger. For plan features and overrides, see [Entitlements](../entitlements/README.md). For a history of billable events and corrections, see [Usage Metering](../usage-metering/README.md). The
[SEO crawl example](examples/seo-crawl/demo.mjs) admits a crawl budget, enqueues the job in the
same transaction, settles the measured pages and cancels a second crawl.

## Verify

Run these from this directory with the Node major pinned at the Stack root.

```sh
pnpm install --frozen-lockfile
pnpm build:library
pnpm api-report
pnpm ready
```

`pnpm test:consumer` packs `@makerkit/limits` and `@makerkit/stack-kit`, installs the tarballs in
a fresh consumer and checks every entry point there, including `./testing` on PGlite. With
`STACK_TEST_DATABASE_URL` set it also runs the SEO crawl example. `pnpm test:postgres` runs the
PostgreSQL suite (isolation guard, lock waits and the preview upgrade) in uniquely named schemas
that it drops afterwards. Without the variable, `test:consumer` skips the example and
`test:postgres` skips its suite, each with a hint; with `CI` set they fail instead.

```sh
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm test:consumer
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm test:postgres
```
