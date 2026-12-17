import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { createBooking } from "@makerkit/booking";
import type { BookingService } from "@makerkit/booking";
import { drizzleAdapter } from "@makerkit/booking-drizzle";
import { migrations, postgresAdapter } from "@makerkit/booking-postgres";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, inject, it } from "vite-plus/test";

// The root README's production examples use the default `booking` schema and
// DATABASE_URL. Worker databases are private to this file while it runs.
const orders = pgTable("readme_orders", {
  id: text("id").primaryKey(),
  bookingId: text("booking_id").notNull(),
});

let url: string;
let previousDatabaseUrl: string | undefined;

async function connectWithPg() {
  // README: Production setup, node-postgres.
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const adapter = postgresAdapter(fromPg(pool));

  // Fail fast if the migrations above have not run.
  await adapter.checkSchema();

  const booking = createBooking({ adapter });

  return { pool, booking };
}

async function connectWithDrizzle() {
  // README: Production setup, Drizzle.
  const db = drizzle(new Pool({ connectionString: process.env.DATABASE_URL }));
  const adapter = drizzleAdapter(db);

  await adapter.checkSchema();

  const booking = createBooking({ adapter });

  return { db, booking };
}

async function configureClinic<Tx>(booking: BookingService<Tx>, accountId: string) {
  const clinic = booking.forTenant(accountId);
  const doctor = await clinic.resources.create({ kind: "person", name: "Dr. Rossi" });

  await clinic.schedules.create({
    resourceId: doctor.id,
    name: "Always open",
    timeZone: "UTC",
    isDefault: true,
    rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
      weekday,
      start: "00:00",
      end: "24:00",
    })),
  });

  const visit = await clinic.bookingTypes.create({
    name: "Consultation",
    durationMinutes: 30,
    assignments: [{ resourceId: doctor.id }],
  });

  const now = Date.now();
  const { slots } = await clinic.availability.list({
    bookingTypeId: visit.id,
    range: { from: new Date(now).toISOString(), to: new Date(now + 86_400_000).toISOString() },
  });

  return { bookingTypeId: visit.id, slots };
}

beforeEach(async () => {
  url = await getWorkerDatabaseUrl(inject);
  previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;

  await withClient(url, async (client) => {
    await migrate({ executor: fromPg(client), migrations });
    await client.query(
      "CREATE TABLE readme_orders (id text PRIMARY KEY, booking_id text NOT NULL)",
    );
  });
});

afterEach(async () => {
  if (previousDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = previousDatabaseUrl;
  }

  await withClient(url, async (client) => {
    await client.query("DROP TABLE readme_orders");
    await client.query("DROP SCHEMA booking CASCADE");
  });
});

describe("root README production examples", () => {
  it("connects through node-postgres after migrating", async () => {
    const { pool, booking } = await connectWithPg();

    try {
      const room = await booking
        .forTenant("default")
        .resources.create({ kind: "room", name: "Room" });
      expect(await booking.forTenant("default").resources.get({ id: room.id })).toMatchObject({
        name: "Room",
      });
    } finally {
      await pool.end();
    }
  });

  it("commits a booking with the caller's Drizzle write, and rolls both back", async () => {
    const { db, booking } = await connectWithDrizzle();
    const accountId = "clinic";
    const name = "Ann";
    const email = "ann@example.com";

    try {
      const { bookingTypeId, slots } = await configureClinic(booking, accountId);
      const [startsAt, secondStart] = slots.map((slot) => slot.startsAt);

      async function placeOrder(orderId: string, startsAt: string) {
        // README: Drizzle, joining your transaction.
        await db.transaction(async (tx) => {
          const appointment = await booking.forTenant(accountId).bookings.create(
            {
              bookingTypeId,
              startsAt,
              attendees: [{ name, email }],
              idempotencyKey: orderId,
            },
            { transaction: tx },
          );

          await tx.insert(orders).values({ id: orderId, bookingId: appointment.id });
        });
      }

      await placeOrder("order-1", startsAt!);

      // An existing order row makes the insert fail, which also rolls back the booking.
      await db.insert(orders).values({ id: "order-2", bookingId: "elsewhere" });
      await expect(placeOrder("order-2", secondStart!)).rejects.toThrow();

      const page = await booking.forTenant(accountId).bookings.list({ bookingTypeId });
      const rows = await db.select().from(orders);

      expect(page.items.map((item) => item.startsAt)).toEqual([startsAt]);
      expect(rows).toEqual([
        { id: "order-1", bookingId: page.items[0]!.id },
        { id: "order-2", bookingId: "elsewhere" },
      ]);
    } finally {
      await db.$client.end();
    }
  });
});
