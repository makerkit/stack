import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import pg from "pg";
import type { Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { postgresAdapter } from "../../src/index.ts";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";
import { runCommandRace } from "../helpers/command-race.ts";
import {
  insertOnlyCommands,
  insertOnlyHost,
  insertOnlyHostDefault,
  replacementCommand,
} from "../helpers/insert-only-commands.ts";

const schema = "insert_only_race";
const rounds = process.env.CI ? 200 : 1;

type ConfigurationUpsert = ReturnType<typeof insertOnlyCommands>[number];

async function withRaceDatabase(run: (pool: Pool) => Promise<void>): Promise<void> {
  const pool = new pg.Pool({ connectionString: await getWorkerDatabaseUrl(inject), max: 4 });

  try {
    const installer = await pool.connect();

    try {
      await installCommandCandidate(installer, schema);
    } finally {
      installer.release();
    }

    await run(pool);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
}

async function expectWinningAggregate(
  adapter: BookingAdapter<SqlExecutor>,
  command: ConfigurationUpsert,
  id: string,
  round: number,
): Promise<void> {
  const input = { tenantId: "a", id };

  switch (command.type) {
    case "resource.upsert":
      expect(await adapter.read.resources.get(input)).toEqual({ ...command.resource, version: 1 });
      break;
    case "schedule.upsert":
      expect(await adapter.read.schedules.get(input)).toEqual({ ...command.schedule, version: 1 });
      expect(await adapter.read.resources.get({ tenantId: "a", id: "host" })).toMatchObject({
        defaultScheduleId: id,
        version: round + 2,
      });
      break;
    case "bookingType.upsert":
      expect(await adapter.read.bookingTypes.get(input)).toEqual({
        ...command.bookingType,
        version: 1,
      });
      break;
  }
}

async function findRaceWinner(
  pool: Pool,
  contenders: ConfigurationUpsert[],
): Promise<ConfigurationUpsert> {
  const outcomes = await runCommandRace(pool, schema, contenders);

  expect(outcomes.filter((outcome) => outcome.result?.ok)).toHaveLength(1);
  expect(outcomes.filter((outcome) => outcome.result?.ok === false)).toEqual([
    { result: { ok: false, reason: "version_mismatch" }, error: null },
  ]);
  expect(outcomes.every((outcome) => outcome.error === null)).toBe(true);

  const winner = outcomes.findIndex((outcome) => outcome.result?.ok === true);

  return contenders[winner]!;
}

// PRD 11 DEC004, ADR-0015/0020, R3/R5. Each contender has its own backend and barrier.
describe("US025 concurrent insert-only configuration", () => {
  it.each([0, 1, 2])(
    "command %i commits one complete aggregate and rejects the loser",
    async (index) => {
      await withRaceDatabase(async (pool) => {
        const adapter = postgresAdapter(fromPg(pool), { schema });
        expect(await adapter.execute(insertOnlyHost())).toMatchObject({ ok: true });
        // The booking type's assignment relies on the host's default schedule.
        if (index === 2) {
          expect(await adapter.execute(insertOnlyHostDefault())).toMatchObject({ ok: true });
        }

        for (let round = 0; round < rounds; round++) {
          const id = `target-${round}`;
          const command = insertOnlyCommands(id)[index]!;
          const winner = await findRaceWinner(pool, [command, replacementCommand(command)]);

          await expectWinningAggregate(adapter, winner, id, round);
          expect(await adapter.execute(command)).toEqual({ ok: false, reason: "version_mismatch" });
        }
      });
    },
    180_000,
  );
});
