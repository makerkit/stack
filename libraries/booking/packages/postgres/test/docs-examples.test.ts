import { migrations, postgresAdapter } from "@makerkit/booking-postgres";
import { migrate, plan, renderSql } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import type { Pool } from "pg";

async function install(pool: Pool) {
  const executor = fromPg(pool);

  const before = await plan({ executor, migrations });
  const applied = await migrate({ executor, migrations });
  const compatible = await postgresAdapter(executor).checkSchema();
  const script = await renderSql({ migrations });

  return { before, applied, compatible, script };
}

import { BookingError } from "@makerkit/booking";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

function createAdapters(
  pool: Pool,
  transactional: TransactionalSqlExecutor,
  queryOnly: SqlExecutor,
) {
  const pooled = postgresAdapter(fromPg(pool), { schema: "booking" });
  const interactive = postgresAdapter(transactional);
  const atomic = postgresAdapter(queryOnly);

  return { pooled, interactive, atomic };
}

import type { BookingCommand } from "@makerkit/booking/adapter";

async function joinCallerTransaction(executor: TransactionalSqlExecutor, command: BookingCommand) {
  const adapter = postgresAdapter(executor);

  return executor.transaction(async (transaction) => {
    const result = await adapter.execute(command, { transaction });
    const resources = await adapter.read.resources.list(
      { tenantId: command.tenantId, limit: 25 },
      { transaction },
    );

    return { result, resources };
  });
}

async function compose(pool: Pool, command: BookingCommand) {
  const adapter = postgresAdapter(fromPg(pool));

  if (adapter.transaction === undefined) {
    throw new BookingError("VALIDATION_FAILED", "Transaction support is required.", {
      details: { reason: "transaction_unsupported", value: "transaction" },
    });
  }

  return adapter.transaction(async (transaction) => {
    const result = await adapter.execute(command, { transaction });
    const resources = await adapter.read.resources.list(
      { tenantId: command.tenantId, limit: 25 },
      { transaction },
    );

    return { result, resources };
  });
}

const drizzleConfig = {
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  schemaFilter: ["public"],
};

export default drizzleConfig;

import { readFile } from "node:fs/promises";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

const purge: BookingCommand = {
  type: "idempotency.purgeExpired",
  tenantId: "docs-tenant",
  before: "2026-02-01T00:00:00.000Z",
};

function createRecordingExecutor() {
  const statements: string[] = [];
  const session: SqlExecutor = {
    async query<R>(statement: string, _params: unknown[]): Promise<{ rows: R[] }> {
      statements.push(statement);

      const rows = statement.includes("execute_command")
        ? [{ result: { ok: true, replayed: false, bookingId: null, affected: 0 } }]
        : [];

      return { rows: rows as R[] };
    },
  };
  const transaction = vi.fn(async (fn: (tx: SqlExecutor) => Promise<unknown>) => fn(session));
  const executor: TransactionalSqlExecutor = {
    query: session.query.bind(session),
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return (await transaction(fn)) as T;
    },
  };

  return { executor, session, statements, transaction };
}

describe("README persistence examples", () => {
  it("keeps every TypeScript example in this type-checked file", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const source = await readFile(new URL("./docs-examples.test.ts", import.meta.url), "utf8");
    const examples = [...readme.matchAll(/```ts\n([\s\S]*?)\n```/g)];

    expect(examples).toHaveLength(5);

    for (const example of examples) {
      const snippet = example[1];
      expect(snippet).toBeDefined();
      expect(source.replace(/\s+/g, "")).toContain(snippet!.replace(/\s+/g, ""));
    }
  });

  it("preserves overload types and keeps construction lazy", () => {
    const { executor, session, statements } = createRecordingExecutor();
    const connect = vi.fn();
    const pool = { query: vi.fn(), connect } as unknown as Pool;
    const adapters = createAdapters(pool, executor, session);

    expectTypeOf(adapters.pooled).toEqualTypeOf<BookingAdapter<SqlExecutor>>();
    expectTypeOf(adapters.interactive).toEqualTypeOf<BookingAdapter<SqlExecutor>>();
    expectTypeOf(adapters.atomic).toEqualTypeOf<BookingAdapter<never>>();
    expect(adapters.pooled.capabilities.joinTransaction).toBe(true);
    expect(adapters.interactive.capabilities.joinTransaction).toBe(true);
    expect(adapters.atomic.capabilities.joinTransaction).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
    expectTypeOf(install).parameter(0).toEqualTypeOf<Pool>();
    expect(drizzleConfig.schemaFilter).toEqual(["public"]);
  });

  it("joins the caller session for both the command and the following read", async () => {
    const { executor, statements, transaction } = createRecordingExecutor();
    const result = await joinCallerTransaction(executor, purge);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(result.result).toEqual({ ok: true, replayed: false, bookingId: null, affected: 0 });
    expect(result.resources).toEqual({ items: [], nextCursor: null });
    expect(statements[0]).toMatch(/^SAVEPOINT /);
    expect(statements.some((statement) => statement.includes("execute_command"))).toBe(true);
    expect(statements.some((statement) => statement.includes('"booking"."resources"'))).toBe(true);
  });

  it("uses one pool session for library-owned composition", async () => {
    const { session, statements } = createRecordingExecutor();
    const release = vi.fn();
    const client = {
      async query(statement: string, params: unknown[] = []) {
        const result = await session.query(statement, params);
        return { ...result, command: statement };
      },
      on: vi.fn(),
      removeListener: vi.fn(),
      release,
    };
    const connect = vi.fn(async () => client);
    const query = vi.fn();
    const pool = { query, connect, totalCount: 0 } as unknown as Pool;
    const result = await compose(pool, purge);

    expect(result.resources.items).toEqual([]);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(statements[0]).toBe("BEGIN");
    expect(statements.at(-1)).toBe("COMMIT");
    expect(release).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });
});
