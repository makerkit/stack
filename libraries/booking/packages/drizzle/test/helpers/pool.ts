import { withClient } from "@makerkit/booking-testing/integration";
import { Pool } from "pg";
import type { Client } from "pg";

/** Keeps migration setup on a dedicated client and application queries on a Pool. */
export async function withPool<T>(
  url: string,
  fn: (pool: Pool, client: Client) => Promise<T>,
): Promise<T> {
  const pool = new Pool({ connectionString: url, max: 5 });
  try {
    return await withClient(url, (client) => fn(pool, client));
  } finally {
    await pool.end();
  }
}
