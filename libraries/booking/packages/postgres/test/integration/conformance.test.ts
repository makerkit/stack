import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { runConformance } from "@makerkit/booking-testing";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { Pool } from "pg";
import { inject } from "vite-plus/test";
import { postgresAdapter } from "../../src/index.ts";
import { migrate } from "../helpers/session.ts";

const CONNECTIONS = 32;
let counter = 0;

// Shared conformance suite (PRD 12) over node-postgres and real PostgreSQL.
runConformance<SqlExecutor>(
  async () => {
    const url = await getWorkerDatabaseUrl(inject);
    const schema = `conf_${process.pid}_${counter++}`;

    await withClient(url, (client) => migrate({ client, schema }));
    const pool = new Pool({
      connectionString: url,
      max: CONNECTIONS,
      connectionTimeoutMillis: 15_000,
    });

    return {
      adapter: postgresAdapter(fromPg(pool), { schema }),
      async dispose() {
        await pool.end();
        await withClient(url, (client) => client.query(`DROP SCHEMA "${schema}" CASCADE`));
      },
    };
  },
  { name: "postgres (node-postgres)", concurrency: { connections: CONNECTIONS } },
);
