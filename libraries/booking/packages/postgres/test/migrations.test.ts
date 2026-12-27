import { createBooking } from "@makerkit/booking";
import { driverBooking, seedDriverReferences } from "./recipes/driver-fixtures.ts";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { migrate, plan } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { describe, expect, it } from "vite-plus/test";
import { postgresAdapter } from "../src/index.ts";
import { migrations } from "../src/migrations.ts";
import { catalogSnapshot, releaseCatalogSnapshotPath } from "./helpers/catalog-snapshot.ts";
import type { MigrationClient } from "./helpers/session.ts";

const baselineChecksum = "dc3abc380886cb3ab9fe409f640dcb71524f15fe33aa44f7b79ff204a150b8e6";

const rescheduleChecksum = "82a00fe60523295dc6f8a25e3fe21e70bbebbf85a5547308415d784f27187fd2";
const blocksChecksum = "2cde717c622517f301e22643a37e08960cec8006bebcc57c780fa86e5c12af1e";

async function readMigrationFile(name: string): Promise<string> {
  return readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function withDatabase(
  run: (executor: TransactionalSqlExecutor, client: MigrationClient) => Promise<void>,
): Promise<void> {
  const database = new PGlite({ extensions: { btree_gist } });
  const client: MigrationClient = {
    async query(statement, values) {
      if (values !== undefined) return database.query<Record<string, unknown>>(statement, values);
      const results = await database.exec(statement);
      return { rows: (results.at(-1)?.rows ?? []) as Record<string, unknown>[] };
    },
  };
  try {
    await run(fromPGlite(database), client);
  } finally {
    await database.close();
  }
}

describe("Booking installation", () => {
  it("uses the canonical SQL for each immutable migration", async () => {
    const files = await readdir(new URL("../migrations/", import.meta.url));
    expect(files.filter((name) => name.endsWith(".sql")).sort()).toEqual([
      "0001_init.sql",
      "0002_resource_blocks.sql",
      "0003_reschedule_block.sql",
    ]);
    const source = await readMigrationFile("0001_init.sql");
    expect(sha256(source)).toBe(baselineChecksum);
    const second = await readMigrationFile("0002_resource_blocks.sql");
    expect(sha256(second)).toBe(blocksChecksum);
    const third = await readMigrationFile("0003_reschedule_block.sql");
    expect(sha256(third)).toBe(rescheduleChecksum);
    expect(migrations.migrations).toEqual([
      { version: 1, name: "0001_init.sql", sql: source },
      { version: 2, name: "0002_resource_blocks.sql", sql: second },
      { version: 3, name: "0003_reschedule_block.sql", sql: third },
    ]);
  });

  it("installs the full schema, records each ledger row, and reruns without writes", async () => {
    await withDatabase(async (executor, client) => {
      const schema = "Command_Installation";
      expect((await plan({ executor, migrations, schema })).pending).toMatchObject([
        { namespace: "core", version: 1, name: "0001_init.sql" },
        { namespace: "core", version: 2, name: "0002_resource_blocks.sql" },
        { namespace: "core", version: 3, name: "0003_reschedule_block.sql" },
      ]);
      expect(await migrate({ executor, migrations, schema })).toMatchObject({
        version: 3,
        applied: [{ version: 1 }, { version: 2 }, { version: 3 }],
      });
      expect(await postgresAdapter(executor, { schema }).checkSchema()).toEqual({ version: 3 });
      expect(await catalogSnapshot(client, schema)).toBe(
        await readFile(releaseCatalogSnapshotPath, "utf8"),
      );
      expect((await migrate({ executor, migrations, schema })).applied).toEqual([]);
      expect(
        (
          await client.query(
            `SELECT namespace, version, name, checksum FROM "${schema}".schema_migrations
             ORDER BY version`,
          )
        ).rows,
      ).toEqual([
        { namespace: "core", version: 1, name: "0001_init.sql", checksum: baselineChecksum },
        {
          namespace: "core",
          version: 2,
          name: "0002_resource_blocks.sql",
          checksum: blocksChecksum,
        },
        {
          namespace: "core",
          version: 3,
          name: "0003_reschedule_block.sql",
          checksum: rescheduleChecksum,
        },
      ]);
    });
  });

  it("upgrades v1 in place, protects blocks from legacy writes and rolls back failed block claims", async () => {
    await withDatabase(async (executor, raw) => {
      const v1 = { ...migrations, migrations: migrations.migrations.slice(0, 1) };
      await migrate({ executor, migrations: v1 });
      await seedDriverReferences(executor);
      const adapter = postgresAdapter(executor);
      await expect(adapter.checkSchema()).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { requiredVersion: 3, actualVersion: 1 },
      });
      const legacy = async (id: string) =>
        (
          await raw.query("SELECT booking.execute_command($1::jsonb) AS result", [
            JSON.stringify({ v: 1, ...driverBooking(id) }),
          ])
        ).rows[0]?.result;
      expect(await legacy("before-upgrade")).toMatchObject({ ok: true });
      const upgraded = await migrate({ executor, migrations });
      expect(upgraded.applied).toMatchObject([{ version: 2 }, { version: 3 }]);
      const client = createBooking({ adapter }).forTenant("driver-tenant");
      const request = {
        resourceId: "host",
        startsAt: "2026-02-10T09:00Z",
        endsAt: null,
        idempotencyKey: "closure",
      };
      const blocks = client.staff().blocks;
      await expect(blocks.create(request)).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
      expect((await client.bookings.get({ id: "before-upgrade" })).status).toBe("confirmed");
      await client.staff().bookings.cancel({ id: "before-upgrade" }, { allowStarted: true });
      const block = await blocks.create(request);
      expect(await legacy("blocked")).toEqual({ ok: false, reason: "conflict" });
      await expect(blocks.create({ ...request, idempotencyKey: "second" })).rejects.toMatchObject({
        code: "SLOT_UNAVAILABLE",
      });
      await expect(blocks.create({ ...request, reason: "changed" })).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_REUSED",
      });
      const cancelled = await blocks.cancel({ id: block.id, idempotencyKey: "cancel" });
      expect(await blocks.create(request)).toEqual(cancelled);
      expect(await blocks.cancel({ id: block.id })).toEqual(cancelled);
      expect(await legacy("released")).toMatchObject({ ok: true });
      expect(
        (
          await raw.query(
            "SELECT count(*)::int AS n FROM booking.idempotency_keys WHERE block_id IS NOT NULL",
          )
        ).rows,
      ).toEqual([{ n: 2 }]);
      expect(await migrate({ executor, migrations })).toMatchObject({ version: 3, applied: [] });
    });
  });

  it("moves an existing v2 closure and reads its reschedule claim after upgrading", async () => {
    await withDatabase(async (executor) => {
      const v2 = { ...migrations, migrations: migrations.migrations.slice(0, 2) };
      await migrate({ executor, migrations: v2 });
      await seedDriverReferences(executor);
      const adapter = postgresAdapter(executor);
      const tenantId = "driver-tenant";
      const blocks = createBooking({ adapter }).forTenant(tenantId).staff().blocks;
      const original = await blocks.create({
        resourceId: "host",
        startsAt: "2026-02-10T09:00Z",
        endsAt: null,
        reason: "Lunch",
      });
      expect((await migrate({ executor, migrations })).applied).toMatchObject([{ version: 3 }]);
      const move = { id: original.id, startsAt: "2026-02-10T11:00:00.000Z", endsAt: null };
      await expect
        .soft(
          adapter.blocks!.write({
            type: "block.reschedule",
            tenantId,
            idempotency: null,
            block: { ...original, ...move },
          }),
        )
        .rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "command_invalid" } });
      expect(await blocks.reschedule({ ...move, idempotencyKey: "edit" })).toEqual({
        ...original,
        ...move,
      });
      const claim = await adapter.read.idempotency.find({
        tenantId,
        scope: "blocks.reschedule",
        key: "edit",
      });
      expect(claim).toMatchObject({ blockId: original.id, bookingId: null });
      const cancelled = await blocks.cancel({ id: original.id });
      expect(await blocks.reschedule({ ...move, idempotencyKey: "edit" })).toEqual(cancelled);
    });
  });

  it("rejects a mismatched ledger without modifying the stored rows", async () => {
    await withDatabase(async (executor, client) => {
      await migrate({ executor, migrations });
      await client.query(
        "INSERT INTO booking.resources(tenant_id,id,kind,name) VALUES ('tenant','room','room','Room')",
      );
      // The preceding pre-release schema used a different command function.
      const checksum = "2f423beaaaddb72856a0c960e4a561cd920fab4bf281e9618c918cb85ed2db52";
      await client.query("UPDATE booking.schema_migrations SET checksum = $1 WHERE version = 1", [
        checksum,
      ]);
      await expect(migrate({ executor, migrations })).rejects.toMatchObject({
        code: "MIGRATION_CHECKSUM_MISMATCH",
      });
      await expect(postgresAdapter(executor).checkSchema()).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "migration_checksum_mismatch" },
      });
      expect((await client.query("SELECT name FROM booking.resources")).rows).toEqual([
        { name: "Room" },
      ]);
      expect(
        (
          await client.query(
            "SELECT version, checksum FROM booking.schema_migrations WHERE version = 1",
          )
        ).rows,
      ).toEqual([{ version: 1, checksum }]);
    });
  });

  it("reports a missing installation and schema drift as SCHEMA_OUTDATED", async () => {
    await withDatabase(async (executor, client) => {
      await expect(postgresAdapter(executor).checkSchema()).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "schema_missing", requiredVersion: 3, actualVersion: 0 },
      });
      await migrate({ executor, migrations });
      await client.query(
        "ALTER TABLE booking.resource_blocks DROP CONSTRAINT resource_blocks_no_overlap",
      );
      await expect(postgresAdapter(executor).checkSchema()).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "block_exclusion_missing", actualVersion: 3 },
      });
      await client.query("ALTER TABLE booking.allocations DROP CONSTRAINT allocations_no_overlap");
      await expect(postgresAdapter(executor).checkSchema()).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "allocation_exclusion_missing", actualVersion: 3 },
      });
    });
  });
});
