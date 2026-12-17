import { Pool } from "pg";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { postgresAdapter } from "../../dist/index.mjs";

const pool = new Pool({ connectionString: process.env.REVIEW2_DATABASE_URL, max: 1 });
try {
  const adapter = postgresAdapter(fromPg(pool));
  try {
    await adapter.transaction(async (transaction) => {
      await transaction.query("SET LOCAL idle_in_transaction_session_timeout = '50ms'", []);
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    process.exitCode = 1;
  } catch (error) {
    if (
      error.code === "ADAPTER_ERROR" &&
      error.details?.reason === "driver_error" &&
      error.message === "Booking database operation failed." &&
      error.cause === undefined &&
      pool.totalCount === 0
    ) {
      process.stdout.write("sanitized rejection\n");
    } else {
      process.exitCode = 2;
    }
  }
} finally {
  await pool.end();
}
