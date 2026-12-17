import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import pg from "pg";
import { inject } from "vite-plus/test";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";
import { review2CommandSuite } from "../helpers/review2-command-suite.ts";

review2CommandSuite(async (run) => {
  const client = new pg.Client({ connectionString: await getWorkerDatabaseUrl(inject) });
  await client.connect();
  try {
    await installCommandCandidate(client);
    await run(client);
  } finally {
    await client.query("DROP SCHEMA IF EXISTS booking CASCADE");
    await client.end();
  }
});
