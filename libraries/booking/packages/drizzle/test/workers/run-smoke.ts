import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { unstable_dev } from "wrangler";

const directory = new URL("./", import.meta.url);
const importsOnly = process.argv.includes("--imports-only");
const databaseUrl = process.env.STACK_TEST_DATABASE_URL;

async function checkPackagedImports(): Promise<void> {
  const visited = new Set<string>();
  const entry = import.meta.resolve("@makerkit/booking-drizzle");
  assert(entry.endsWith("/dist/index.mjs"), "Smoke must use the built package entry");

  async function inspect(url: string): Promise<void> {
    if (visited.has(url)) return;
    visited.add(url);

    const source = await readFile(new URL(url), "utf8");
    // Inspect executable code only; source maps and embedded migration SQL are not imports.
    const imports = source.matchAll(
      /^\s*(?:import\s*(?:\(\s*|[^;\n]*?\sfrom\s*)?|export\s+[^;\n]*?\sfrom\s*)["']([^"']+)["']/gm,
    );
    for (const match of imports) {
      const specifier = match[1]!;
      assert(
        !specifier.startsWith("node:") && !builtinModules.includes(specifier),
        `Node import in adapter: ${specifier}`,
      );
      // The migration set is plain SQL in the root entry now; only the CLI is Node-only.
      assert(!/(?:^|\/)cli(?:[.-]|$)/.test(specifier), `Node-only entry in adapter: ${specifier}`);

      if (specifier.startsWith(".")) {
        await inspect(new URL(specifier, url).href);
      } else {
        assert(
          [
            "@makerkit/booking",
            "@makerkit/booking/adapter",
            "kysely",
            "drizzle-orm",
            "drizzle-orm/pg-core",
            "@makerkit/booking-postgres",
            "@makerkit/stack-kit",
            "@makerkit/stack-kit/sql",
            // Duck-typed over a pg Pool; the entry does not import pg itself.
            "@makerkit/stack-kit/sql/pg",
          ].includes(specifier),
          `Unexpected adapter runtime dependency: ${specifier}`,
        );
        // stack-kit's root and SQL entries are dependency-free; inspect them like our own modules.
        if (specifier.startsWith("@makerkit/stack-kit")) {
          await inspect(import.meta.resolve(specifier));
        }

        if (specifier === "@makerkit/booking-postgres") {
          await inspect(import.meta.resolve(specifier));
        }
      }
    }
  }

  await inspect(entry);
  const schemaEntry = import.meta.resolve("@makerkit/booking-drizzle/schema");
  assert(schemaEntry.endsWith("/dist/schema.mjs"));
  await inspect(schemaEntry);
  console.log(
    `Packaged adapter import check passed (${visited.size} built modules; no Node builtins, pg or CLI entry).`,
  );
}

async function installFixture(client: Client, schema: string): Promise<void> {
  await migrate({ executor: fromPg(client), migrations, schema });
  await client.query(
    `CREATE TABLE "${schema}".application_rows (tenant_id text NOT NULL, id text NOT NULL, PRIMARY KEY (tenant_id, id))`,
  );
  await client.query(`CREATE FUNCTION "${schema}".fail_smoke_event()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $body$
    BEGIN
      IF NEW.booking_id = 'late-failure' THEN
        RAISE EXCEPTION 'injected Workers smoke failure';
      END IF;
      RETURN NEW;
    END
    $body$`);
  await client.query(`CREATE TRIGGER fail_smoke_event
    BEFORE INSERT ON "${schema}".booking_events
    FOR EACH ROW
    EXECUTE FUNCTION "${schema}".fail_smoke_event()`);
}

async function verifyCommittedRows(
  client: Client,
  schema: string,
  tenantId: string,
): Promise<void> {
  const result = await client.query(
    `SELECT
    (SELECT count(*)::int FROM "${schema}".bookings WHERE tenant_id = $1) AS bookings,
    (SELECT count(*)::int FROM "${schema}".allocations WHERE tenant_id = $1) AS allocations,
    (SELECT count(*)::int FROM "${schema}".booking_events WHERE tenant_id = $1) AS events,
    (SELECT count(*)::int FROM "${schema}".application_rows WHERE tenant_id = $1) AS application,
    (SELECT name FROM "${schema}".resources WHERE tenant_id = $1 AND id = 'host') AS caller`,
    [tenantId],
  );
  assert.deepEqual(result.rows, [
    { bookings: 1, allocations: 1, events: 1, application: 1, caller: "Caller committed" },
  ]);
}

async function exerciseRuntime(schema: string, client?: Client): Promise<void> {
  // Wrangler's dev API can keep waiting after a denied bind. Fail promptly in
  // restricted sandboxes before starting its workerd process and file watchers.
  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  // Keep Wrangler's generated middleware and logs beside this standalone harness.
  process.chdir(fileURLToPath(directory));
  process.env.WRANGLER_LOG_PATH ??= fileURLToPath(new URL(".wrangler/smoke.log", directory));

  const worker = await unstable_dev(fileURLToPath(new URL("worker.ts", directory)), {
    config: fileURLToPath(new URL("wrangler.jsonc", directory)),
    local: true,
    ip: "127.0.0.1",
    port: 0,
    inspectorPort: 0,
    persist: false,
    vars: { BOOKING_SMOKE_SCHEMA: schema },
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false },
  });

  try {
    const imported = await worker.fetch("http://localhost/imports");
    assert.equal(imported.status, 200);
    assert.deepEqual(await imported.json(), { imported: true });
    console.log("PASS: built adapter imports inside local workerd (nodejs_compat).");

    if (client === undefined) return;

    // A second request catches accidental reuse of a connection owned by the first.
    const tenants = new Set<string>();
    for (let request = 0; request < 2; request++) {
      const response = await worker.fetch("http://localhost/smoke");
      if (response.status !== 200) {
        assert.fail(`Worker returned ${response.status}: ${await response.text()}`);
      }
      const result: unknown = await response.json();
      assert(typeof result === "object" && result !== null && "tenantId" in result);
      assert(typeof result.tenantId === "string");
      assert(!tenants.has(result.tenantId));
      tenants.add(result.tenantId);
      assert.deepEqual(result, {
        tenantId: result.tenantId,
        create: true,
        conflict: true,
        joinedRollback: true,
        read: true,
        getterCalls: 3,
      });
      await verifyCommittedRows(client, schema, result.tenantId);
    }

    console.log(
      "PASS: local workerd + Hyperdrive binding, two requests, create/conflict/read/joined rollback and independent committed-row assertions.",
    );
    console.log(
      "Hosted Hyperdrive remains unverified; this test uses Wrangler's local database connection.",
    );
  } finally {
    await worker.stop();
  }
}

async function main(): Promise<void> {
  if (!databaseUrl && !importsOnly) {
    // Locally a missing database skips with a hint; CI must run the smoke (conventions §9).
    if (process.env.CI) {
      console.error(
        "test:workers: STACK_TEST_DATABASE_URL is unset in CI. Set it to a disposable real PostgreSQL database (btree_gist required).",
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      "SKIP test:workers: STACK_TEST_DATABASE_URL is unset. Set it to a disposable real PostgreSQL database (btree_gist required). No database smoke assertions ran.",
    );
    return;
  }

  await checkPackagedImports();

  if (importsOnly) {
    await exerciseRuntime("booking_import_smoke");
    console.log("Database smoke assertions were not run (--imports-only).");
    return;
  }

  // This connection is only for Node-side fixture installation and verification.
  // It is never bundled into or shared with the Worker.
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  const schema = `workers_${randomUUID().replaceAll("-", "")}`;
  const bindingKey = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
  const previousBinding = process.env[bindingKey];
  process.env[bindingKey] = databaseUrl;
  let connected = false;

  try {
    await client.connect();
    connected = true;
    await installFixture(client, schema);
    await exerciseRuntime(schema, client);
  } finally {
    try {
      if (connected) {
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
    } finally {
      try {
        await client.end();
      } finally {
        if (previousBinding === undefined) delete process.env[bindingKey];
        else process.env[bindingKey] = previousBinding;
      }
    }
  }
}

function failureCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
  }

  return "WORKERS_SMOKE_FAILED";
}

try {
  await main();
} catch (error) {
  // Never print assertion values, SQL, causes or connection strings.
  console.error(failureCode(error));
  process.exitCode = 1;
}
