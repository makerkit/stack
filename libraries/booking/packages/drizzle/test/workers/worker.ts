import { BookingError } from "@makerkit/booking";
import type { BookingAdapter, BookingCommand } from "@makerkit/booking/adapter";
import { drizzleAdapter } from "@makerkit/booking-drizzle";
import { createBookingSchema } from "@makerkit/booking-drizzle/schema";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { pgSchema, text } from "drizzle-orm/pg-core";
import postgres from "postgres";

interface Environment {
  HYPERDRIVE: { connectionString: string };
  BOOKING_SMOKE_SCHEMA: string;
}

const at = "2026-02-10T09:00:00.000Z";
const end = "2026-02-10T09:30:00.000Z";

// This assertion belongs to the smoke harness, not a public library boundary.
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Database = PostgresJsDatabase<Record<string, never>>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

function failureCode(error: unknown): string {
  if (error instanceof BookingError) return error.code;

  return "WORKERS_SMOKE_FAILED";
}

function create(tenantId: string, id: string): Extract<BookingCommand, { type: "booking.create" }> {
  return {
    type: "booking.create",
    tenantId,
    idempotency: null,
    booking: {
      id,
      tenantId,
      bookingTypeId: "visit",
      status: "confirmed",
      startsAt: at,
      endsAt: end,
      version: 1,
      metadata: {},
      cancellation: null,
      createdAt: at,
      updatedAt: at,
      allocations: [
        { resourceId: "host", startsAt: at, endsAt: end, blockedStartsAt: at, blockedEndsAt: end },
      ],
      attendees: [],
    },
    event: { id: `${id}:event`, tenantId, bookingId: id, type: "created", at, payload: { v: 1 } },
  };
}

async function seedTenant(
  transaction: Transaction,
  schema: string,
  tenantId: string,
): Promise<void> {
  await transaction.execute(sql`
    INSERT INTO ${sql.identifier(schema)}.resources (tenant_id, id, kind, name)
    VALUES (${tenantId}, 'host', 'person', 'Host'), (${tenantId}, 'free', 'person', 'Free')
  `);
  await transaction.execute(sql`
    INSERT INTO ${sql.identifier(schema)}.booking_types
      (tenant_id, id, name, duration_minutes, booking_window)
    VALUES (${tenantId}, 'visit', 'Visit', 30, '{"kind":"rolling","days":30}')
  `);
}

async function verifyJoinedCommands(
  adapter: BookingAdapter<Transaction>,
  transaction: Transaction,
  schema: string,
  tenantId: string,
): Promise<void> {
  const conflict = await adapter.execute(create(tenantId, "conflict"), { transaction });
  assert(!conflict.ok && conflict.reason === "conflict", "Expected overlap conflict");

  // A runner-installed event trigger fails after the booking/allocation writes.
  // The joined savepoint must roll these back without aborting caller writes.
  const failing = create(tenantId, "late-failure");
  failing.booking.allocations[0]!.resourceId = "free";

  let rolledBack = false;
  try {
    await adapter.execute(failing, { transaction });
  } catch (error) {
    assert(error instanceof BookingError && error.code === "ADAPTER_ERROR", "Unexpected failure");
    rolledBack = true;
  }
  assert(rolledBack, "Expected injected late failure");
  assert(
    (await adapter.read.bookings.get({ tenantId, id: "late-failure" }, { transaction })) === null,
    "Failed booking survived",
  );
  const booking = await adapter.read.bookings.get({ tenantId, id: "created" }, { transaction });
  assert(booking?.allocations.length === 1, "Joined read failed after savepoint rollback");

  await transaction.execute(sql`
    UPDATE ${sql.identifier(schema)}.resources
    SET name = 'Caller committed'
    WHERE tenant_id = ${tenantId} AND id = 'host'
  `);
}

async function verifyCallerRollback(
  database: Database,
  adapter: BookingAdapter<Transaction>,
  applicationRows: ReturnType<typeof createApplicationRows>,
  tenantId: string,
): Promise<void> {
  // A caller rollback must remove both its application row and a successful booking.
  const rollback = new Error("Intentional caller rollback");
  try {
    await database.transaction(async (transaction) => {
      await transaction.insert(applicationRows).values({ tenantId, id: "rolled-back" });
      const command = create(tenantId, "rolled-back");
      command.booking.allocations[0]!.resourceId = "free";
      const result = await adapter.execute(command, { transaction });
      assert(result.ok, "Joined booking failed");
      throw rollback;
    });
  } catch (error) {
    assert(error === rollback, "Unexpected rollback failure");
  }
}

function createApplicationRows(schema: string) {
  return pgSchema(schema).table("application_rows", {
    tenantId: text("tenant_id").notNull(),
    id: text("id").notNull(),
  });
}

async function runSmoke(environment: Environment) {
  // Workers connections must be opened and closed within their owning request.
  const sqlClient = postgres(environment.HYPERDRIVE.connectionString, {
    prepare: false,
    max: 1,
    connect_timeout: 10,
    fetch_types: false,
  });

  try {
    const database = drizzle(sqlClient);
    let getterCalls = 0;
    const adapter = drizzleAdapter(
      () => {
        getterCalls++;
        return database;
      },
      { schema: environment.BOOKING_SMOKE_SCHEMA },
    );
    const tenantId = crypto.randomUUID();
    const schema = environment.BOOKING_SMOKE_SCHEMA;
    const applicationRows = createApplicationRows(schema);

    assert(getterCalls === 0, "Construction resolved the getter");
    assert((await adapter.checkSchema()).version === 2, "Expected schema version 2");
    assert(Number(getterCalls) === 1, "Schema operation did not pin one database");

    await database.transaction((transaction) => seedTenant(transaction, schema, tenantId));
    const created = await adapter.execute(create(tenantId, "created"));
    assert(created.ok && created.affected === 1 && !created.replayed, "Create failed");
    assert(Number(getterCalls) === 2, "Command did not pin one database");

    await database.transaction(async (transaction) => {
      await transaction.insert(applicationRows).values({ tenantId, id: "committed" });
      await verifyJoinedCommands(adapter, transaction, schema, tenantId);
    });
    assert(Number(getterCalls) === 2, "Joined calls resolved the root getter");

    await verifyCallerRollback(database, adapter, applicationRows, tenantId);
    assert(Number(getterCalls) === 2, "Rollback resolved the root getter");

    const resource = await adapter.read.resources.get({ tenantId, id: "host" });
    assert(resource?.name === "Caller committed", "Caller transaction did not commit");
    assert(Number(getterCalls) === 3, "Read did not pin one database");

    return {
      tenantId,
      create: true,
      conflict: true,
      joinedRollback: true,
      read: true,
      getterCalls,
    };
  } finally {
    await sqlClient.end({ timeout: 5 });
  }
}

/** Local-only HTTP smoke endpoint; imports the built adapter through its public entry. */
export default {
  async fetch(request: Request, environment: Environment): Promise<Response> {
    if (new URL(request.url).pathname === "/imports") {
      return Response.json({
        imported: typeof drizzleAdapter === "function" && typeof createBookingSchema === "function",
      });
    }

    try {
      return Response.json(await runSmoke(environment));
    } catch (error) {
      // Only fixed error codes may reach runtime logs or responses.
      console.error(failureCode(error));
      return Response.json({ error: "Workers smoke assertion failed." }, { status: 500 });
    }
  },
};
