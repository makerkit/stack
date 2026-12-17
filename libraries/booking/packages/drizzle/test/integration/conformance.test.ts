import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { runConformance } from "@makerkit/booking-testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { inject } from "vite-plus/test";
import { drizzleAdapter } from "../../src/index.ts";

const CONNECTIONS = 32;
let counter = 0;

// Shared conformance suite (PRD 12) over drizzleAdapter, node-postgres and real PostgreSQL.
runConformance(
  async () => {
    const url = await getWorkerDatabaseUrl(inject);
    const schema = `confdz_${process.pid}_${counter++}`;

    await withClient(url, (client) => migrate({ executor: fromPg(client), migrations, schema }));
    const pool = new Pool({
      connectionString: url,
      max: CONNECTIONS,
      connectionTimeoutMillis: 15_000,
    });

    return {
      adapter: drizzleAdapter(drizzle(pool), { schema }),
      async dispose() {
        await pool.end();
        await withClient(url, (client) => client.query(`DROP SCHEMA "${schema}" CASCADE`));
      },
    };
  },
  { name: "drizzle (node-postgres)", concurrency: { connections: CONNECTIONS } },
);
