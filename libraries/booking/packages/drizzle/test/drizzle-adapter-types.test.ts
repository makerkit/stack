import { createBooking } from "@makerkit/booking";
import type { BookingClient } from "@makerkit/booking";
import type { AdapterTransaction, BookingAdapter } from "@makerkit/booking/adapter";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { expectTypeOf, it } from "vite-plus/test";
import { drizzleAdapter } from "../src/index.ts";
import type { DrizzleAdapterOptions, DrizzleDatabase, DrizzleTransaction } from "../src/index.ts";

const applicationSchema = {
  accounts: pgTable("accounts", { id: integer().primaryKey(), label: text().notNull() }),
};
type Schema = typeof applicationSchema;
type NodeDatabase = NodePgDatabase<Schema>;
type PgliteApplicationDatabase = PgliteDatabase<Schema>;
type PostgresJsApplicationDatabase = PostgresJsDatabase<Schema>;
type NativeTx<Db extends { transaction: unknown }> = Db["transaction"] extends (
  fn: (tx: infer Tx) => Promise<unknown>,
) => Promise<unknown>
  ? Tx
  : never;

// Compiled but never invoked: use the actual exported factory with all supported drivers.
async function compileFixtures(
  node: NodeDatabase,
  pglite: PgliteApplicationDatabase,
  postgresJs: PostgresJsApplicationDatabase,
  nonJoining: BookingAdapter,
  nonJoiningClient: BookingClient,
) {
  const options: DrizzleAdapterOptions = { schema: "Mixed_Booking" };
  const adapter = drizzleAdapter(node, options);
  const lazy = drizzleAdapter(() => node);
  const pgliteAdapter = drizzleAdapter(pglite);
  const postgresJsAdapter = drizzleAdapter(postgresJs);
  type Tx = NativeTx<NodeDatabase>;

  expectTypeOf(adapter).toEqualTypeOf<BookingAdapter<Tx>>();
  expectTypeOf(lazy).toEqualTypeOf(adapter);
  expectTypeOf(pgliteAdapter).toEqualTypeOf<BookingAdapter<NativeTx<PgliteApplicationDatabase>>>();
  expectTypeOf(drizzleAdapter(() => pglite)).toEqualTypeOf(pgliteAdapter);
  expectTypeOf(postgresJsAdapter).toEqualTypeOf<
    BookingAdapter<NativeTx<PostgresJsApplicationDatabase>>
  >();
  expectTypeOf(drizzleAdapter(() => postgresJs)).toEqualTypeOf(postgresJsAdapter);
  expectTypeOf<AdapterTransaction<typeof adapter>>().toEqualTypeOf<Tx>();
  expectTypeOf(node).toExtend<DrizzleDatabase<Tx>>();
  expectTypeOf<Tx>().toExtend<DrizzleTransaction<Tx>>();
  expectTypeOf(createBooking({ adapter }).forTenant("default")).toEqualTypeOf<BookingClient<Tx>>();

  await node.transaction(async (tx) => {
    const row = await tx.query.accounts.findFirst();
    expectTypeOf(row).toEqualTypeOf<{ id: number; label: string } | undefined>();
    await tx.insert(applicationSchema.accounts).values({ id: 1, label: "app" });
    await adapter.read.resources.get({ tenantId: "tenant", id: "resource" }, { transaction: tx });
    await createBooking({ adapter })
      .forTenant("default")
      .resources.get({ id: "resource" }, { transaction: tx });
  });

  await pglite.transaction(async (tx) => {
    await pgliteAdapter.read.resources.get(
      { tenantId: "tenant", id: "resource" },
      { transaction: tx },
    );
    expectTypeOf(await tx.query.accounts.findFirst()).toEqualTypeOf<
      { id: number; label: string } | undefined
    >();
  });
  await postgresJs.transaction(async (tx) => {
    await postgresJsAdapter.read.resources.get(
      { tenantId: "tenant", id: "resource" },
      { transaction: tx },
    );
    expectTypeOf(await tx.query.accounts.findFirst()).toEqualTypeOf<
      { id: number; label: string } | undefined
    >();
  });

  // @ts-expect-error A root database has no rollback() and cannot be joined.
  await adapter.read.resources.get({ tenantId: "tenant", id: "resource" }, { transaction: node });
  await adapter.read.resources.get(
    { tenantId: "tenant", id: "resource" },
    // @ts-expect-error A foreign transaction does not retain the native application's types.
    { transaction: { rollback() {} } },
  );
  // @ts-expect-error ADR-0020: joining adapters cannot be erased to never.
  const _erased: BookingAdapter = adapter;
  // @ts-expect-error ADR-0020: non-joining adapters cannot gain a transaction type.
  const _granted: BookingAdapter<Tx> = nonJoining;
  // @ts-expect-error ADR-0020: explicit generics cannot grant transaction support.
  const _grantedClient = createBooking<Tx>({ adapter: nonJoining });
  // @ts-expect-error ADR-0020: non-joining clients cannot be widened.
  const _widenedClient: BookingClient<Tx> = nonJoiningClient;
  // @ts-expect-error Invariance also prevents widening to unknown.
  const _unknownAdapter: BookingAdapter<unknown> = adapter;
}

it("US008 compiles native Tx inference and the four ADR-0020 variance guards", () => {
  expectTypeOf(compileFixtures).toBeFunction();
});
