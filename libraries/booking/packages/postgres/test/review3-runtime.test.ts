import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { postgresAdapter } from "../src/postgres-adapter.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

const command = {
  type: "idempotency.purgeExpired" as const,
  tenantId: "a",
  before: "2026-02-01T00:00:00.000Z",
};

function instrumentedExecutor() {
  let inFlight = 0;
  let maximum = 0;
  const statements: string[] = [];
  const session: SqlExecutor = {
    async query<R>(sql: string): Promise<{ rows: R[] }> {
      statements.push(sql);
      inFlight++;
      maximum = Math.max(maximum, inFlight);

      try {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        const rows = sql.includes("execute_command")
          ? [{ result: { ok: true, replayed: false, bookingId: null, affected: 0 } }]
          : [];
        return { rows: rows as R[] };
      } finally {
        inFlight--;
      }
    },
  };
  const executor: TransactionalSqlExecutor = {
    query: session.query.bind(session),
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return fn(session);
    },
  };

  return { executor, session, statements, maximum: () => maximum };
}

describe("round 3 PostgreSQL runtime regressions", () => {
  it.each(["external", "composition"] as const)(
    "RR3 serializes joined reads and commands on a %s handle",
    async (mode) => {
      const fixture = instrumentedExecutor();
      const adapter = postgresAdapter(fixture.executor);
      const run = async (transaction: SqlExecutor) => {
        await Promise.all([
          adapter.read.resources.get({ tenantId: "a", id: "missing" }, { transaction }),
          adapter.execute(command, { transaction }),
          adapter.read.schedules.list({ tenantId: "a", limit: 5 }, { transaction }),
          adapter.execute(command, { transaction }),
        ]);
      };

      if (mode === "external") await run(fixture.session);
      else await adapter.transaction!(run);

      expect(fixture.maximum()).toBe(1);
      expect(fixture.statements).toHaveLength(8);
      expect(fixture.statements[0]).toContain('"resources"');
      expect(fixture.statements[1]).toMatch(/^SAVEPOINT/);
      expect(fixture.statements[4]).toContain('"schedules"');
    },
  );

  it("TX5 documents transaction joining and bounded pool and lock waits", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain("every call must pass `{ transaction }`");
    expect(readme).toContain("non-joined write on the same resource");
    expect(readme).toContain("root transaction inside");
    expect(readme).toContain("root read with pool `max: 1`");
    expect(readme).toContain("connectionTimeoutMillis");
    expect(readme).toContain("lock_timeout");
  });
});
