import { createBooking } from "@makerkit/booking";
import type { AnyBookingClient, BookingClient } from "@makerkit/booking";
import { memoryAdapter } from "@makerkit/booking/memory";
import { postgresAdapter } from "@makerkit/booking-postgres";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { expectTypeOf, it } from "vite-plus/test";
import { drizzleAdapter } from "../src/index.ts";

/** Application test setup written once for every adapter. */
async function seed(client: AnyBookingClient): Promise<void> {
  await client.resources.create({ id: "room", kind: "room", name: "Room" });
}

// Compiled but never invoked.
async function compileFixtures(executor: TransactionalSqlExecutor, database: NodePgDatabase) {
  const memoryClient = createBooking({ adapter: memoryAdapter() }).forTenant("tenant");
  const pgClient = createBooking({ adapter: postgresAdapter(executor) }).forTenant("tenant");
  const drizzleClient = createBooking({ adapter: drizzleAdapter(database) }).forTenant("tenant");

  await seed(memoryClient);
  await seed(pgClient);
  await seed(drizzleClient);
  expectTypeOf(pgClient).toEqualTypeOf<BookingClient<SqlExecutor>>();

  await database.transaction(async (drizzleTx) => {
    // @ts-expect-error A Drizzle transaction cannot join a client backed by a pg executor.
    await pgClient.resources.get({ id: "room" }, { transaction: drizzleTx });
    // @ts-expect-error A Drizzle-backed client cannot stand in for a pg-backed client.
    const _confused: BookingClient<SqlExecutor> = drizzleClient;
  });
}

it("lets one seed function accept memory, pg and Drizzle clients without widening Tx", () => {
  expectTypeOf(compileFixtures).toBeFunction();
});
