import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "Command_Resource";
const s = quoteSchemaName(schema);
const createdAt = "2026-02-01T00:00:00.123Z";
const updatedAt = "2026-02-02T12:00:00.456Z";
type UpsertResource = Extract<BookingCommand, { type: "resource.upsert" }>;
const success = { ok: true, replayed: false, bookingId: null, affected: 1 };

function upsert(): UpsertResource {
  return {
    type: "resource.upsert",
    tenantId: "a",
    resource: {
      id: "resource",
      tenantId: "a",
      kind: "person",
      name: "Host",
      defaultScheduleId: null,
      metadata: { nested: { enabled: true }, labels: ["host"] },
      archivedAt: null,
      createdAt,
      updatedAt: createdAt,
    },
  };
}

async function withCandidate(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await installCommandCandidate(client, schema);
    await client.query("BEGIN");
    try {
      await client.query(
        `INSERT INTO ${s}.schedules
          (tenant_id, id, resource_id, name, time_zone, created_at, updated_at)
        VALUES
          ('a', 'shared', NULL, 'Shared', 'UTC', $1, $1),
          ('b', 'foreign-only', NULL, 'Foreign', 'UTC', $1, $1)`,
        [createdAt],
      );
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function execute(client: Client, command: UpsertResource): Promise<CommandResult> {
  const result = await client.query<{ result: CommandResult }>(
    `SELECT ${s}.execute_command($1::jsonb) AS result`,
    [encodeCommand(command)],
  );
  return result.rows[0]!.result;
}

async function resources(client: Client): Promise<unknown[]> {
  const result = await client.query(`SELECT tenant_id, id, version, kind, name, default_schedule_id,
      metadata, archived_at, created_at, updated_at
    FROM ${s}.resources
    WHERE tenant_id IN ('a', 'b')
    ORDER BY tenant_id, id`);
  return result.rows;
}

async function expectRejectedWithoutWrites(
  client: Client,
  command: UpsertResource,
  code: string,
): Promise<void> {
  const before = await resources(client);
  await client.query("SAVEPOINT invalid_resource");
  await expect(execute(client, command)).rejects.toMatchObject({ code });
  await client.query("ROLLBACK TO SAVEPOINT invalid_resource");
  await client.query("RELEASE SAVEPOINT invalid_resource");
  expect(await resources(client)).toEqual(before);
  // A rejected command must leave the caller transaction usable.
  expect((await client.query("SELECT 1 AS usable")).rows).toEqual([{ usable: 1 }]);
}

// ADR-0015, DEC016/DEC017, R3/R5 and EC008.
describe("resource.upsert tenant-owned resources", () => {
  it("inserts every supplied field and returns a non-replayed logical target count", async () => {
    await withCandidate(async (client) => {
      const command = upsert();
      expect(await execute(client, command)).toEqual(success);
      expect(await resources(client)).toEqual([
        {
          tenant_id: "a",
          version: 1,
          id: "resource",
          kind: "person",
          name: "Host",
          default_schedule_id: null,
          metadata: command.resource.metadata,
          archived_at: null,
          created_at: new Date(createdAt),
          updated_at: new Date(createdAt),
        },
      ]);
      expect(await execute(client, command)).toEqual(success);
      expect(await resources(client)).toHaveLength(1);
    });
  });

  it("replaces mutable fields, preserves creation time and clears nullable fields", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, upsert())).toEqual(success);
      const command = upsert();
      command.resource = {
        ...command.resource,
        kind: "room",
        name: "Meeting room",
        defaultScheduleId: "shared",
        metadata: { capacity: 4 },
        archivedAt: updatedAt,
        createdAt: updatedAt,
        updatedAt,
      };
      expect(await execute(client, command)).toEqual(success);
      expect(await resources(client)).toEqual([
        {
          tenant_id: "a",
          id: "resource",
          kind: "room",
          name: "Meeting room",
          version: 2,
          default_schedule_id: "shared",
          metadata: { capacity: 4 },
          archived_at: new Date(updatedAt),
          created_at: new Date(createdAt),
          updated_at: new Date(updatedAt),
        },
      ]);

      command.resource.defaultScheduleId = null;
      command.resource.archivedAt = null;
      command.resource.metadata = {};
      expect(await execute(client, command)).toEqual(success);
      expect(await resources(client)).toEqual([
        expect.objectContaining({
          default_schedule_id: null,
          archived_at: null,
          metadata: {},
          created_at: new Date(createdAt),
        }),
      ]);
    });
  });

  it("isolates identical resource and schedule IDs across tenants", async () => {
    await withCandidate(async (client) => {
      const foreign = upsert();
      foreign.tenantId = "b";
      foreign.resource = { ...foreign.resource, tenantId: "b", name: "Foreign host" };
      expect(await execute(client, foreign)).toEqual(success);
      await client.query(
        `INSERT INTO ${s}.schedules
          (tenant_id, id, name, time_zone, created_at, updated_at)
        VALUES ('b', 'shared', 'Foreign shared', 'UTC', $1, $1)`,
        [createdAt],
      );
      const before = await resources(client);
      const command = upsert();
      command.resource.defaultScheduleId = "shared";
      expect(await execute(client, command)).toEqual(success);
      command.resource.name = "Updated local host";
      expect(await execute(client, command)).toEqual(success);
      expect(await resources(client)).toEqual([
        expect.objectContaining({ tenant_id: "a", name: "Updated local host" }),
        ...before,
      ]);
    });
  });

  it.each(["missing", "foreign-only"])(
    "EC008/R3: rejects the %s default schedule on insert and update atomically",
    async (scheduleId) => {
      await withCandidate(async (client) => {
        const command = upsert();
        command.resource.defaultScheduleId = scheduleId;
        await expectRejectedWithoutWrites(client, command, "23503");

        expect(await execute(client, upsert())).toEqual(success);
        command.resource.name = "Must roll back";
        command.resource.metadata = { changed: true };
        command.resource.archivedAt = updatedAt;
        command.resource.updatedAt = updatedAt;
        await expectRejectedWithoutWrites(client, command, "23503");
      });
    },
  );

  it("EC008: rejects an entity from a different tenant before writes", async () => {
    await withCandidate(async (client) => {
      const command = upsert();
      command.resource.tenantId = "b";
      await expectRejectedWithoutWrites(client, command, "22023");
    });
  });

  it("rejects incomplete or malformed resource fields without writes", async () => {
    await withCandidate(async (client) => {
      const patches = [
        { kind: null },
        { name: 1 },
        { metadata: null },
        { metadata: [] },
        { defaultScheduleId: 1 },
        { archivedAt: "infinity" },
      ];
      const invalidResources: Record<string, unknown>[] = patches.map((patch) => ({
        ...upsert().resource,
        ...patch,
      }));
      for (const field of ["kind", "name", "metadata", "defaultScheduleId", "archivedAt"]) {
        const resource: Record<string, unknown> = { ...upsert().resource };
        delete resource[field];
        invalidResources.push(resource);
      }

      for (const resource of invalidResources) {
        const before = await resources(client);
        await client.query("SAVEPOINT invalid_shape");
        await expect(
          client.query(`SELECT ${s}.execute_command($1::jsonb)`, [
            JSON.stringify({ ...upsert(), v: 1, resource }),
          ]),
        ).rejects.toMatchObject({ code: "22023", message: "command_invalid" });
        await client.query("ROLLBACK TO SAVEPOINT invalid_shape");
        await client.query("RELEASE SAVEPOINT invalid_shape");
        expect(await resources(client)).toEqual(before);
      }
    });
  });
});
