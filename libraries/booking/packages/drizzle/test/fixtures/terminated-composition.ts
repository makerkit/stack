import { BookingError } from "@makerkit/booking";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { drizzleAdapter } from "../../src/drizzle-adapter.ts";

const pool = new Pool({ connectionString: process.env.REVIEW3_DATABASE_URL, max: 2 });
const adapter = drizzleAdapter(drizzle(pool));
try {
  await adapter.transaction!(async (tx) => {
    const result = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
    const pid: unknown = result.rows[0]?.pid;
    await pool.query("SELECT pg_terminate_backend($1)", [pid]);
    // Let pg deliver the idle checked-out client's asynchronous error event.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  throw new Error("Unexpected successful composition");
} catch (error) {
  if (!(error instanceof BookingError) || error.code !== "ADAPTER_ERROR") throw error;
  if (Object.hasOwn(error, "query") || Object.hasOwn(error, "cause")) throw error;
  console.log("sanitized; process alive");
} finally {
  await pool.end();
}
