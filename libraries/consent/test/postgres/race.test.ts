import { createPostgresConsent, type ConsentDecision } from "@makerkit/consent";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
if (!connectionString && process.env.CI)
  throw new Error("A disposable STACK_TEST_DATABASE_URL is required in CI.");

describe.skipIf(!connectionString)("consent submission boundary", () => {
  const schema = "consent_" + crypto.randomUUID().replaceAll("-", "");
  const pool = new pg.Pool({ connectionString, max: 3 });
  const executor = fromPg(pool);
  const consent = createPostgresConsent({ executor, schema });

  beforeAll(async () => {
    await consent.migrate();
  });
  afterAll(async () => {
    try {
      await executor.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`, []);
    } finally {
      await pool.end();
    }
  });

  test.each(["unsubscribe", "erase"] as const)(
    "final check waits for concurrent %s",
    async (action) => {
      const who = { tenantId: "one", subjectId: action };
      const address = { ...who, channel: "email", purpose: "news" };
      const occurredAt = new Date(0);
      await consent.record({
        ...address,
        occurredAt,
        action: "subscribe",
        eventId: "start",
        evidenceId: "signup",
        expectedRevision: 0,
      });
      const claim = await executor.transaction((tx) => consent.inTransaction(tx).check(address));
      expect(claim.allowed).toBe(true);
      let waiting: Promise<ConsentDecision>;
      await executor.transaction(async (tx) => {
        const joined = consent.inTransaction(tx);
        if (action === "erase") await joined.erase(who);
        else
          await joined.record({
            ...address,
            occurredAt,
            action,
            eventId: "end",
            evidenceId: "click",
          });

        const started = Promise.withResolvers<number>();
        waiting = executor.transaction(async (worker) => {
          const { rows } = await worker.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
            [],
          );
          started.resolve(rows[0]!.pid);
          return consent.inTransaction(worker).check(address);
        });
        const pid = await Promise.race([
          started.promise,
          waiting.then(() => {
            throw new Error("unexpected early decision");
          }),
        ]);
        // Observe an actual blocked worker from a third connection, never a timer.
        let blocked = false;
        for (let attempt = 0; attempt < 500 && !blocked; attempt++) {
          const { rows } = await executor.query<{ waiting: boolean }>(
            "SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting",
            [pid],
          );
          blocked = rows[0]!.waiting;
        }
        expect(blocked).toBe(true);
        expect((await consent.check({ ...address, tenantId: "other" })).reason).toBe("missing");
      });
      expect(await waiting!).toEqual({
        allowed: false,
        reason: action === "erase" ? "erased" : "unsubscribed",
        revision: 2,
      });
    },
  );
});
