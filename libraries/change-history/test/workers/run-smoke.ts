import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { unstable_dev } from "wrangler";
import { migrations } from "@makerkit/change-history/postgres";

const directory = new URL("./", import.meta.url);
const databaseUrl = process.env.STACK_TEST_DATABASE_URL;

async function verify(client: Client, schema: string, tenantId: string): Promise<void> {
  const { rows } = await client.query(
    `SELECT
      (SELECT count(*)::int FROM "${schema}".host_row WHERE tenant_id = $1) AS host,
      (SELECT string_agg(target_id || ':' || state || ':' || version, ',' ORDER BY target_id)
         FROM "${schema}".head WHERE tenant_id = $1) AS heads,
      (SELECT count(*)::int FROM "${schema}".revision
         WHERE tenant_id = $1 AND field_values->>'excerpt' IS NOT NULL) AS text`,
    [tenantId],
  );
  // e1 was written by the host, then erased; e2's failed write left nothing behind.
  assert.deepEqual(rows, [{ host: 1, heads: "e1:erased:2", text: 0 }]);
}

async function main(): Promise<void> {
  if (!databaseUrl) {
    // Locally a missing database skips with a hint; CI must run the smoke (conventions §9).
    if (process.env.CI) {
      console.error("test:workers: STACK_TEST_DATABASE_URL is unset in CI.");
      process.exitCode = 1;
      return;
    }
    console.log("SKIP test:workers: STACK_TEST_DATABASE_URL is unset. No assertions ran.");
    return;
  }
  assert(
    import.meta.resolve("@makerkit/change-history").endsWith("/dist/index.mjs"),
    "Smoke must use the built package entry",
  );

  // Wrangler's dev API can keep waiting after a denied bind. Fail promptly in
  // restricted sandboxes before starting its workerd process and file watchers.
  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  // This connection only installs and verifies fixtures. It is never shared with the Worker.
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  const schema = `workers_${randomUUID().replaceAll("-", "")}`;
  const bindingKey = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
  process.env[bindingKey] = databaseUrl;
  await client.connect();
  try {
    await migrate({ executor: fromPg(client), migrations, schema });
    await client.query(
      `CREATE TABLE "${schema}".host_row (tenant_id text NOT NULL, id text NOT NULL, PRIMARY KEY (tenant_id, id))`,
    );

    process.chdir(fileURLToPath(directory));
    process.env.WRANGLER_LOG_PATH ??= fileURLToPath(new URL(".wrangler/smoke.log", directory));
    const worker = await unstable_dev(fileURLToPath(new URL("worker.ts", directory)), {
      config: fileURLToPath(new URL("wrangler.jsonc", directory)),
      local: true,
      ip: "127.0.0.1",
      port: 0,
      inspectorPort: 0,
      persist: false,
      vars: { CHANGE_HISTORY_SMOKE_SCHEMA: schema },
      experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false },
    });
    try {
      const imported = await worker.fetch("http://localhost/imports");
      assert.equal(imported.status, 200);

      for (const driver of ["postgres", "pg"]) {
        const response = await worker.fetch(`http://localhost/smoke?driver=${driver}`);
        const result = (await response.json()) as Record<string, unknown>;
        if (response.status !== 200) assert.fail(`${driver}: ${JSON.stringify(result)}`);
        assert.deepEqual(result, {
          tenantId: result["tenantId"],
          driver,
          recorded: true,
          replayed: true,
          rolledBack: true,
          stale: true,
          confirmed: true,
          alreadyConfirmed: true,
          feed: ["e1:evidence_add", "e1:erase"],
          conflict: true,
        });
        await verify(client, schema, result["tenantId"] as string);
        console.log(
          `PASS: Drizzle ${driver} driver in local workerd over a Hyperdrive binding: joined record, replay, savepoint rollback, stale, single-use confirm with erasure, feed.`,
        );
      }
      console.log(
        "Hosted Hyperdrive remains unverified; this test uses Wrangler's local database connection.",
      );
    } finally {
      await worker.stop();
    }
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof assert.AssertionError ? error.message : "WORKERS_SMOKE_FAILED");
  console.error(error);
  process.exitCode = 1;
}
