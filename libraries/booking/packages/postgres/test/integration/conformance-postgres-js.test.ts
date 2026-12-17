import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { runConformance } from "@makerkit/booking-testing";
import postgres from "postgres";
import { inject } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { postgresAdapter } from "../../src/index.ts";
import { migrate } from "../helpers/session.ts";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";

const CONNECTIONS = 32;
let counter = 0;

// Shared conformance suite (PRD 12) over the postgres.js transport and real PostgreSQL.
runConformance<SqlExecutor>(
  async () => {
    const url = await getWorkerDatabaseUrl(inject);
    const schema = `confjs_${process.pid}_${counter++}`;

    await withClient(url, (client) => migrate({ client, schema }));
    const database = postgres(url, { prepare: false, max: CONNECTIONS });

    return {
      adapter: postgresAdapter(fromPostgresJs(database), { schema }),
      async dispose() {
        await database.end();
        await withClient(url, (client) => client.query(`DROP SCHEMA "${schema}" CASCADE`));
      },
    };
  },
  { name: "postgres (postgres.js)", concurrency: { connections: CONNECTIONS } },
);
