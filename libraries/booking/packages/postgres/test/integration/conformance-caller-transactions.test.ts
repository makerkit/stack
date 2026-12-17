import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { resolveRounds } from "@makerkit/booking-testing";
import type { PoolClient } from "pg";
import { Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { postgresAdapter } from "../../src/index.ts";
import { migrate } from "../helpers/session.ts";

// R1 for caller-owned transactions at every isolation level (PRD 12 US007). The generic suite
// cannot choose an isolation level, so this PostgreSQL-specific test covers the gap.
const CONTENDERS = 10;
const LEVELS = ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"] as const;

function sessionOf(connection: PoolClient): SqlExecutor {
  return {
    async query<R>(text: string, params: unknown[]): Promise<{ rows: R[] }> {
      const result = await connection.query(text, params);
      return { rows: result.rows as R[] };
    },
  };
}

function createCommand(tenantId: string, id: string) {
  const stamp = "2030-01-01T00:00:00.123Z";
  const start = "2030-01-07T09:00:00.000Z";
  const end = "2030-01-07T09:30:00.000Z";
  return {
    type: "booking.create" as const,
    tenantId,
    idempotency: null,
    booking: {
      id,
      tenantId,
      bookingTypeId: "bt",
      status: "confirmed" as const,
      startsAt: start,
      endsAt: end,
      allocations: [
        {
          resourceId: "r0",
          startsAt: start,
          endsAt: end,
          blockedStartsAt: start,
          blockedEndsAt: end,
        },
      ],
      attendees: [
        {
          name: "G",
          email: "g@example.test",
          timeZone: null,
          externalId: null,
          role: null,
          metadata: {},
        },
      ],
      metadata: {},
      version: 1,
      cancellation: null,
      createdAt: stamp,
      updatedAt: stamp,
    },
    event: {
      id: `${id}:created`,
      tenantId,
      bookingId: id,
      type: "created" as const,
      at: stamp,
      payload: {},
    },
  };
}

describe("caller-owned transaction races", () => {
  it.each(LEVELS)(
    "exactly one contender commits at %s",
    async (level) => {
      const url = await getWorkerDatabaseUrl(inject);
      const schema = `conf_tx_${level.replace(" ", "_").toLowerCase()}`;

      await withClient(url, async (client) => {
        await migrate({ client, schema });
        const pool = new Pool({ connectionString: url, max: CONTENDERS + 2 });
        const adapter = postgresAdapter(fromPg(pool), { schema });
        const rounds = Math.min(resolveRounds({}), 50);

        try {
          for (let round = 0; round < rounds; round++) {
            const tenantId = `tx-${round}`;
            const at = "2030-01-01T00:00:00.123Z";
            // The type's assignment has no schedule of its own, so r0 needs a default.
            await adapter.execute({
              type: "schedule.upsert",
              tenantId,
              schedule: {
                id: "hours",
                tenantId,
                name: "Hours",
                resourceId: null,
                timeZone: "UTC",
                rules: [],
                overrides: [],
                createdAt: at,
                updatedAt: at,
              },
            });
            await adapter.execute({
              type: "resource.upsert",
              tenantId,
              resource: {
                id: "r0",
                tenantId,
                kind: "person",
                name: "H",
                defaultScheduleId: "hours",
                metadata: {},
                archivedAt: null,
                createdAt: at,
                updatedAt: at,
              },
            });
            await adapter.execute({
              type: "bookingType.upsert",
              tenantId,
              bookingType: {
                id: "bt",
                tenantId,
                name: "V",
                slug: null,
                durationMinutes: 30,
                slotIntervalMinutes: 30,
                bufferBeforeMinutes: 0,
                bufferAfterMinutes: 0,
                minNoticeMinutes: 0,
                bookingWindow: { kind: "rolling", days: 365 },
                assignments: [{ resourceId: "r0", scheduleId: null }],
                metadata: {},
                archivedAt: null,
                createdAt: at,
                updatedAt: at,
              },
            });

            const connections = await Promise.all(
              Array.from({ length: CONTENDERS }, () => pool.connect()),
            );
            try {
              for (const connection of connections) {
                await connection.query(`BEGIN ISOLATION LEVEL ${level}`);
              }

              // Take the snapshot before any contender writes, as a real racing request would.
              for (const connection of connections) await connection.query("SELECT 1");

              // Each contender commits as soon as its own command returns, like a real request;
              // losers blocked on the winner's lock proceed only after that commit.
              const outcomes = await Promise.all(
                connections.map(async (connection, index) => {
                  let label: string;
                  try {
                    const result = await adapter.execute(createCommand(tenantId, `c${index}`), {
                      transaction: sessionOf(connection),
                    });
                    label = result.ok ? "ok" : result.reason;
                  } catch (error) {
                    const code =
                      typeof error === "object" && error !== null && "code" in error
                        ? String(error.code)
                        : "unknown";
                    label = `throw:${code}`;
                  }

                  if (label !== "ok") {
                    await connection.query("ROLLBACK");
                    return label;
                  }
                  try {
                    await connection.query("COMMIT");
                    return "committed";
                  } catch {
                    await connection.query("ROLLBACK");
                    return "commit-failed";
                  }
                }),
              );

              // A loser may be told to retry its whole transaction; nothing else may surface.
              const message = `${level} round ${round}: ${outcomes.join(",")}`;
              for (const outcome of outcomes) {
                expect(
                  ["committed", "commit-failed", "conflict", "throw:CONCURRENCY_RETRY_EXHAUSTED"],
                  message,
                ).toContain(outcome);
              }
              expect(
                outcomes.filter((outcome) => outcome === "committed"),
                message,
              ).toHaveLength(1);
            } finally {
              for (const connection of connections) {
                await connection.query("ROLLBACK").catch(() => {});
                connection.release();
              }
            }

            const stored = await adapter.read.bookings.list({ tenantId, limit: 100 });
            expect(stored.items, `${level} round ${round}`).toHaveLength(1);
          }
        } finally {
          await pool.end();
          await client.query(`DROP SCHEMA "${schema}" CASCADE`);
        }
      });
    },
    300_000,
  );
});
