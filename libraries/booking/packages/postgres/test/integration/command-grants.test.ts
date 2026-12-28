import { randomUUID } from "node:crypto";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { migrationSql } from "../helpers/session.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";

const schema = "Command_Grants";
const quotedSchema = quoteSchemaName(schema);
const at = "2026-02-10T09:00:00.123Z";
const command = {
  v: 1,
  type: "resource.upsert",
  tenantId: "a",
  resource: {
    id: "host",
    tenantId: "a",
    kind: "person",
    name: "Host",
    defaultScheduleId: null,
    metadata: {},
    archivedAt: null,
    createdAt: at,
    updatedAt: at,
  },
};

async function withSchema(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await client.query(`CREATE SCHEMA ${quotedSchema}`);
    await client.query("BEGIN");

    try {
      // Roles are cluster-wide. Serialize this file's optional-role provisioning;
      // rolling back also removes new roles and restores pre-existing role grants.
      await client.query("SELECT pg_catalog.pg_advisory_xact_lock(916, 16)");
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    }
  });
}

async function createRole(client: Client): Promise<string> {
  const role = `command_grants_${randomUUID().replaceAll("-", "")}`;
  await client.query(`CREATE ROLE ${quoteSchemaName(role)} NOLOGIN`);
  return role;
}

async function grantTableAccess(client: Client, role: string): Promise<void> {
  const quotedRole = quoteSchemaName(role);
  await client.query(`GRANT USAGE ON SCHEMA ${quotedSchema} TO ${quotedRole}`);
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${quotedSchema} TO ${quotedRole}`,
  );
}

async function execute(client: Client): Promise<unknown> {
  const result = await client.query<{ result: unknown }>(
    `SELECT ${quotedSchema}.execute_command($1::jsonb) AS result`,
    [JSON.stringify(command)],
  );
  return result.rows[0]!.result;
}

async function expectExecutionDenied(client: Client, role: string): Promise<void> {
  await client.query("SAVEPOINT denied_call");
  await client.query(`SET LOCAL ROLE ${quoteSchemaName(role)}`);
  await expect(execute(client)).rejects.toMatchObject({
    code: "42501",
    message: "permission denied for function execute_command",
  });
  await client.query("ROLLBACK TO SAVEPOINT denied_call");
  await client.query("RELEASE SAVEPOINT denied_call");
}

async function optionalRoles(client: Client): Promise<unknown[]> {
  const result = await client.query(
    "SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'authenticated') ORDER BY rolname",
  );
  return result.rows;
}

// ADR-0015 / DEC026 / EC015: server-only execution.
describe("command execution privileges", () => {
  it("installs without provisioning optional roles and fixes the function security settings", async () => {
    await withSchema(async (client) => {
      const rolesBefore = await optionalRoles(client);
      await client.query(await migrationSql(schema));
      expect(await optionalRoles(client)).toEqual(rolesBefore);

      const result = await client.query(
        `SELECT procedure.prosecdef, procedure.proconfig,
          EXISTS (
            SELECT 1
            FROM pg_catalog.aclexplode(procedure.proacl) AS privilege
            WHERE privilege.grantee = 0 AND privilege.privilege_type = 'EXECUTE'
          ) AS public_execute
        FROM pg_catalog.pg_proc AS procedure
        JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
        WHERE namespace.nspname = $1 AND procedure.proname = 'execute_command'`,
        [schema],
      );
      expect(result.rows).toEqual([
        {
          prosecdef: false,
          proconfig: ["search_path=pg_catalog, pg_temp", "TimeZone=UTC"],
          public_execute: false,
        },
      ]);
    });
  });

  it.each(["anon", "authenticated", "web_anon", "authenticator"])(
    "PC4: revokes %s's schema default EXECUTE grant during installation",
    async (role) => {
      await withSchema(async (client) => {
        const exists = await client.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [
          role,
        ]);
        if (exists.rowCount === 0) {
          await client.query(`CREATE ROLE ${quoteSchemaName(role)} NOLOGIN`);
        }

        await client.query(
          `ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${quoteSchemaName(role)}`,
        );
        // Prove the setup grants execution independently of PUBLIC before testing the revoke.
        await client.query(`CREATE FUNCTION ${quotedSchema}.default_probe() RETURNS int
          LANGUAGE sql AS 'SELECT 1'`);
        await client.query(
          `REVOKE EXECUTE ON FUNCTION ${quotedSchema}.default_probe() FROM PUBLIC`,
        );
        const probe = await client.query<{ allowed: boolean }>(
          "SELECT pg_catalog.has_function_privilege($1, $2, 'EXECUTE') AS allowed",
          [role, `${quotedSchema}.default_probe()`],
        );
        expect(probe.rows[0]?.allowed).toBe(true);
        await client.query(`DROP FUNCTION ${quotedSchema}.default_probe()`);

        await client.query(await migrationSql(schema));
        await grantTableAccess(client, role);
        const privilege = await client.query<{ allowed: boolean }>(
          "SELECT pg_catalog.has_function_privilege($1, $2, 'EXECUTE') AS allowed",
          [role, `${quotedSchema}.execute_command(jsonb)`],
        );
        expect(privilege.rows[0]?.allowed).toBe(false);
        await expectExecutionDenied(client, role);
      });
    },
  );

  it("denies a restricted role despite table access and permits the documented server grants under a hostile search path", async () => {
    await withSchema(async (client) => {
      const restrictedRole = await createRole(client);
      const serverRole = await createRole(client);
      await client.query('CREATE SCHEMA "Hostile_Command_Grants"');
      await client.query(`CREATE TABLE "Hostile_Command_Grants".resources
        (tenant_id text, id text, kind text, name text, created_at timestamptz, updated_at timestamptz)`);
      await client.query(
        `INSERT INTO "Hostile_Command_Grants".resources
        (tenant_id, id, kind, name, created_at, updated_at)
        VALUES ('a', 'host', 'person', 'Decoy', $1, $1)`,
        [at],
      );
      await client.query('SET LOCAL search_path = "Hostile_Command_Grants", public, pg_catalog');
      await client.query(await migrationSql(schema));
      await grantTableAccess(client, restrictedRole);
      await grantTableAccess(client, serverRole);
      await expectExecutionDenied(client, restrictedRole);

      await client.query(
        `GRANT EXECUTE ON FUNCTION ${quotedSchema}.execute_command(jsonb) TO ${quoteSchemaName(serverRole)}`,
      );
      await client.query(`SET LOCAL ROLE ${quoteSchemaName(serverRole)}`);
      expect(await execute(client)).toEqual({
        ok: true,
        replayed: false,
        bookingId: null,
        affected: 1,
      });
      await client.query("RESET ROLE");

      const stored = await client.query(`SELECT name FROM ${quotedSchema}.resources`);
      const decoy = await client.query('SELECT name FROM "Hostile_Command_Grants".resources');
      expect(stored.rows).toEqual([{ name: "Host" }]);
      expect(decoy.rows).toEqual([{ name: "Decoy" }]);
    });
  });
});
