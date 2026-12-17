import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import type { BookingCommand } from "@makerkit/booking/adapter";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { postgresAdapter } from "../src/index.ts";
import { migrationSql } from "./helpers/session.ts";
import { encodeCommand } from "../src/internal/command-codec.ts";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import {
  insertOnlyCommands,
  insertOnlyHost,
  replacementCommand,
} from "./helpers/insert-only-commands.ts";

// PGlite boots a full PostgreSQL in WebAssembly per test; slow CI machines need more
// than the default 5 seconds.
vi.setConfig({ testTimeout: 30_000 });

const database = new PGlite({ extensions: { btree_gist } });
const adapter = postgresAdapter(fromPGlite(database));
const success = { ok: true, replayed: false, bookingId: null, affected: 1 };

async function configurationRows() {
  const tables = [
    "resources",
    "schedules",
    "schedule_rules",
    "schedule_overrides",
    "booking_types",
    "booking_type_assignments",
  ];
  const rows: unknown[] = [];

  for (const table of tables) {
    const result = await database.query(`SELECT * FROM booking.${table} ORDER BY tenant_id, 2`);
    rows.push(result.rows);
  }

  return rows;
}

beforeAll(async () => {
  await database.transaction(async (transaction) => {
    await transaction.exec(await migrationSql());
  });
  await adapter.execute(insertOnlyHost());
  await adapter.execute(insertOnlyHost("b"));
}, 30_000);

afterAll(async () => {
  await database.close();
});

// PRD 11 DEC004, ADR-0015/0020, R3/R5. Sequential only; races use real PostgreSQL.
describe("US025 insert-only configuration", () => {
  it.each(insertOnlyCommands("target"))(
    "$type inserts once and rejects replacements without writes",
    async (command) => {
      expect(JSON.parse(encodeCommand(command))).toEqual({ v: 1, ...command });
      expect(await adapter.execute(command)).toEqual(success);
      const before = await configurationRows();

      expect(await adapter.execute(replacementCommand(command))).toEqual({
        ok: false,
        reason: "version_mismatch",
      });
      expect(await configurationRows()).toEqual(before);

      const foreign = insertOnlyCommands("target", "b").find((item) => item.type === command.type)!;
      expect(await adapter.execute(foreign)).toEqual(success);
    },
  );

  it("schedule collision preserves a resource default changed after creation", async () => {
    const command = insertOnlyCommands("another-schedule")[1]!;
    expect(await adapter.execute(command)).toEqual(success);
    const before = await configurationRows();
    const original = insertOnlyCommands("target")[1]!;

    expect(await adapter.execute(replacementCommand(original))).toEqual({
      ok: false,
      reason: "version_mismatch",
    });
    expect(await configurationRows()).toEqual(before);
  });

  it.each(insertOnlyCommands("codec"))(
    "$type rejects invalid versions in the codec and SQL",
    async (command) => {
      for (const expectedVersion of [-1, 0.5, null, "0", 2147483648, NaN, Infinity]) {
        const invalid = { ...command, expectedVersion } as BookingCommand;
        expect(() => encodeCommand(invalid)).toThrowError(
          expect.objectContaining({
            code: "ADAPTER_ERROR",
            details: { reason: "command_invalid", value: "command" },
          }),
        );
        await expect(
          database.query("SELECT booking.execute_command($1::jsonb)", [
            JSON.stringify({ ...invalid, v: 1 }),
          ]),
        ).rejects.toMatchObject({ code: "22023" });
      }
    },
  );
});
