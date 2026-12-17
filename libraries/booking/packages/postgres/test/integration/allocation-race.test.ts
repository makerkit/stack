import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import pg from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { renderMigration } from "../helpers/render-migration.ts";
import { allocationTimes, insertAllocation, seedSchema } from "../fixtures/schema-seed.ts";

const schema = "Allocation_Race";
const s = quoteIdent(schema);
const contenders = 20;
const rounds = process.env.CI ? 200 : 1;

describe("real PostgreSQL allocation race (I2; ADR-0003)", () => {
  it("C39/D7: 20 sessions with sorted resource locks commit one winner and reject 19 with 23P01", async () => {
    const url = await getWorkerDatabaseUrl(inject);
    await withClient(url, async (setup) => {
      const clients = Array.from(
        { length: contenders },
        () => new pg.Client({ connectionString: url }),
      );
      const connected = new Set<pg.Client>();
      try {
        await setup.query("BEGIN");
        await setup.query(renderMigration(undefined, schema));
        await seedSchema(setup, schema);
        await setup.query("COMMIT");

        // Wait for every connection attempt before cleanup, even if one attempt fails.
        const connections = await Promise.allSettled(
          clients.map(async (client) => {
            await client.connect();
            connected.add(client);
          }),
        );
        for (const connection of connections) {
          if (connection.status === "rejected") throw connection.reason;
        }
        const pids = await Promise.all(
          clients.map(async (client) => {
            const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            return result.rows[0]?.pid;
          }),
        );
        expect(pids).not.toContain(undefined);
        expect(new Set(pids).size).toBe(contenders);

        for (let round = 0; round < rounds; round++) {
          const begun = await Promise.allSettled(
            clients.map((client) => client.query("BEGIN ISOLATION LEVEL READ COMMITTED")),
          );
          for (const result of begun) {
            if (result.status === "rejected") throw result.reason;
          }

          // All 20 sessions have begun before the barrier releases any resource lock/insert.
          let release = () => {};
          const barrier = new Promise<void>((resolve) => {
            release = resolve;
          });
          const attempts = clients.map(async (client, index) => {
            await barrier;
            const bookingId = `race_${round}_${index}`;
            try {
              // Same sorted order as the command path; never use ON CONFLICT.
              for (const resourceId of ["r2", "r"].sort()) {
                await client.query(
                  "SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 0))",
                  ["a", resourceId],
                );
              }
              await client.query(
                `INSERT INTO ${s}.bookings
                   (tenant_id, id, booking_type_id, status, starts_at, ends_at)
                 VALUES ('a', $1, 'bt', 'confirmed', $2, $3)`,
                [bookingId, allocationTimes.startsAt, allocationTimes.endsAt],
              );
              for (const resourceId of ["r", "r2"]) {
                await insertAllocation(client, schema, {
                  id: `${bookingId}_${resourceId}`,
                  bookingId,
                  resourceId,
                });
              }
              await client.query("COMMIT");
              return { committed: true, error: undefined };
            } catch (error) {
              await client.query("ROLLBACK");
              return { committed: false, error };
            }
          });
          release();
          // Settle every contender before assertions or cleanup; a failed rollback cannot race teardown.
          const results = await Promise.allSettled(attempts);
          const outcomes = results.map((result) => {
            if (result.status === "rejected") throw result.reason;
            return result.value;
          });
          expect(
            outcomes.filter((outcome) => outcome.committed),
            `round ${round}`,
          ).toHaveLength(1);
          const losers = outcomes.filter((outcome) => !outcome.committed);
          expect(losers, `round ${round}`).toHaveLength(19);
          for (const loser of losers) {
            // Raw driver fields only: public SLOT_UNAVAILABLE mapping belongs to PRD 09/12.
            expect(loser.error, `round ${round}`).toMatchObject({
              code: "23P01",
              constraint: "allocations_no_overlap",
              table: "allocations",
            });
          }
          expect(
            (
              await setup.query(
                `SELECT id FROM ${s}.bookings WHERE tenant_id = 'a' AND id LIKE 'race_%'`,
              )
            ).rows,
          ).toHaveLength(1);
          expect(
            (
              await setup.query(
                `SELECT resource_id FROM ${s}.allocations WHERE tenant_id = 'a' ORDER BY resource_id`,
              )
            ).rows,
          ).toEqual([{ resource_id: "r" }, { resource_id: "r2" }]);
          // Cascades allocations; each round starts from the identical empty allocation state.
          await setup.query(`DELETE FROM ${s}.bookings WHERE tenant_id = 'a' AND id LIKE 'race_%'`);
        }
      } finally {
        await Promise.allSettled(
          clients.map(async (client) => {
            try {
              if (connected.has(client)) await client.query("ROLLBACK");
            } finally {
              await client.end();
            }
          }),
        );
        await setup.query("ROLLBACK");
        await setup.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
      }
    });
  }, 300_000);
});
