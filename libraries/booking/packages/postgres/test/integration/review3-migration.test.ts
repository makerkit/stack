import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import pg from "pg";
import { expect, inject, it } from "vite-plus/test";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";
import {
  executeReview3,
  review3Create,
  review3MigrationSuite,
} from "../helpers/review3-migration-suite.ts";

review3MigrationSuite(async (run) => {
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

it("AB4: old delimiter collision pair does not contend", async () => {
  const connectionString = await getWorkerDatabaseUrl(inject);
  const first = new pg.Client({ connectionString });
  const second = new pg.Client({ connectionString });
  await first.connect();
  await second.connect();
  try {
    await installCommandCandidate(first);
    for (const [tenant, resource] of [
      ["a", "b:c"],
      ["a:b", "c"],
    ]) {
      await first.query(
        "INSERT INTO booking.resources (tenant_id, id, kind, name) VALUES ($1, $2, 'person', 'Host')",
        [tenant, resource],
      );
      await first.query(
        "INSERT INTO booking.booking_types (tenant_id, id, name, duration_minutes) VALUES ($1, 'bt', 'Visit', 30)",
        [tenant],
      );
    }
    await first.query("BEGIN");
    await second.query("BEGIN");
    await second.query("SET LOCAL lock_timeout = '200ms'");
    expect(await executeReview3(first, review3Create("a", "b:c"))).toMatchObject({ ok: true });
    expect(await executeReview3(second, review3Create("a:b", "c"))).toMatchObject({ ok: true });
  } finally {
    await second.query("ROLLBACK");
    await first.query("ROLLBACK");
    await first.query("DROP SCHEMA IF EXISTS booking CASCADE");
    await second.end();
    await first.end();
  }
});
