import type { BookingAdapter } from "@makerkit/booking/adapter";
import type { PostgresAdapterOptions } from "@makerkit/booking-postgres";
import type { SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { integer, pgTable, PgDialect, text } from "drizzle-orm/pg-core";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { boundQuery, compiledQuery } from "./execute-binding-fixture.ts";

// Exact proposed public contract, kept private to this spike until the factory story.
interface DrizzleDatabase<Tx> {
  execute(query: SQL): PromiseLike<unknown>;
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

interface DrizzleTransaction<Tx> extends DrizzleDatabase<Tx> {
  rollback(): never;
}

declare function drizzleAdapter<Tx extends DrizzleTransaction<Tx>>(
  database: DrizzleDatabase<Tx> | (() => DrizzleDatabase<Tx>),
  options?: PostgresAdapterOptions,
): BookingAdapter<Tx>;

const applicationSchema = {
  spikeAccounts: pgTable("us001_accounts", {
    id: integer().primaryKey(),
    label: text().notNull(),
  }),
};

type ApplicationSchema = typeof applicationSchema;
type NodeDatabase = NodePgDatabase<ApplicationSchema>;
type PgliteApplicationDatabase = PgliteDatabase<ApplicationSchema>;
type PostgresJsApplicationDatabase = PostgresJsDatabase<ApplicationSchema>;
type NodeTransaction = Parameters<Parameters<NodeDatabase["transaction"]>[0]>[0];
type PgliteTransaction = Parameters<Parameters<PgliteApplicationDatabase["transaction"]>[0]>[0];
type PostgresJsTransaction = Parameters<
  Parameters<PostgresJsApplicationDatabase["transaction"]>[0]
>[0];

// Never executed: declarations prove inference without inventing a production factory.
async function compileFixtures(
  node: NodeDatabase,
  pglite: PgliteApplicationDatabase,
  postgresJs: PostgresJsApplicationDatabase,
) {
  const nodeAdapter = drizzleAdapter(node);
  const lazyNodeAdapter = drizzleAdapter(() => node, { schema: "booking" });
  const pgliteAdapter = drizzleAdapter(pglite);
  const lazyPgliteAdapter = drizzleAdapter(() => pglite);
  const postgresJsAdapter = drizzleAdapter(postgresJs);
  const lazyPostgresJsAdapter = drizzleAdapter(() => postgresJs);

  expectTypeOf(nodeAdapter).toEqualTypeOf<BookingAdapter<NodeTransaction>>();
  expectTypeOf(lazyNodeAdapter).toEqualTypeOf(nodeAdapter);
  expectTypeOf(pgliteAdapter).toEqualTypeOf<BookingAdapter<PgliteTransaction>>();
  expectTypeOf(lazyPgliteAdapter).toEqualTypeOf(pgliteAdapter);
  expectTypeOf(postgresJsAdapter).toEqualTypeOf<BookingAdapter<PostgresJsTransaction>>();
  expectTypeOf(lazyPostgresJsAdapter).toEqualTypeOf(postgresJsAdapter);

  await nodeAdapter.transaction?.(async (tx) => {
    expectTypeOf(tx).toEqualTypeOf<NodeTransaction>();
    const row = await tx.query.spikeAccounts.findFirst();
    expectTypeOf(row).toEqualTypeOf<{ id: number; label: string } | undefined>();
    await tx.insert(applicationSchema.spikeAccounts).values({ id: 1, label: "node" });
    await nodeAdapter.read.resources.get(
      { tenantId: "tenant", id: "resource" },
      { transaction: tx },
    );
    await tx.transaction(async (nested) => {
      expectTypeOf(nested).toEqualTypeOf<NodeTransaction>();
    });
  });

  await pgliteAdapter.transaction?.(async (tx) => {
    expectTypeOf(tx).toEqualTypeOf<PgliteTransaction>();
    const row = await tx.query.spikeAccounts.findFirst();
    expectTypeOf(row).toEqualTypeOf<{ id: number; label: string } | undefined>();
    await tx.insert(applicationSchema.spikeAccounts).values({ id: 2, label: "pglite" });
  });

  await postgresJsAdapter.transaction?.(async (tx) => {
    expectTypeOf(tx).toEqualTypeOf<PostgresJsTransaction>();
    const row = await tx.query.spikeAccounts.findFirst();
    expectTypeOf(row).toEqualTypeOf<{ id: number; label: string } | undefined>();
    await tx.insert(applicationSchema.spikeAccounts).values({ id: 3, label: "postgres.js" });
  });

  // A root database lacks rollback(), so it cannot be passed as a transaction.
  await nodeAdapter.read.resources.get(
    { tenantId: "tenant", id: "resource" },
    // @ts-expect-error root database is not a native transaction
    { transaction: node },
  );
  // @ts-expect-error invariant adapter cannot erase the transaction requirement
  const _widenedAdapter: BookingAdapter<unknown> = nodeAdapter;
}

describe("US001 Drizzle execute binding spike (ADR-0016, ADR-0020)", () => {
  it("reconstructs compiled SQL with values bound separately", () => {
    const compiled = new PgDialect().sqlToQuery(boundQuery());

    expect(compiled.sql).toBe(compiledQuery.sql);
    expect(compiled.params).toEqual(compiledQuery.parameters);
    expect(compiled.sql).not.toContain("pg_sleep");
  });

  it("keeps the concrete-driver compile fixture available for type checking", () => {
    expectTypeOf(compileFixtures).toBeFunction();
  });
});
