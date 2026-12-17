import { BookingError } from "@makerkit/booking";
import type { BookingCommand } from "@makerkit/booking/adapter";
import { postgresAdapter } from "@makerkit/booking-postgres";
import { sqlSession } from "@makerkit/stack-kit/sql";
import { DrizzleQueryError } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { createTransactionExecutor } from "../src/internal/transaction-executor.ts";

class NativeTransaction {
  readonly execute = vi.fn(async (_query: SQL): Promise<unknown> => ({ rows: [] }));
  readonly nested: NativeTransaction[] = [];
  readonly outcomes: string[] = [];
  lifecycleFailure: unknown;

  async transaction<T>(fn: (tx: NativeTransaction) => Promise<T>): Promise<T> {
    if (this.lifecycleFailure !== undefined) throw this.lifecycleFailure;

    const nested = new NativeTransaction();
    nested.execute.mockImplementation(this.execute);
    this.nested.push(nested);

    try {
      const result = await fn(nested);
      this.outcomes.push("release");

      // Simulate a driver that transforms bare array callback results.
      return Array.isArray(result) ? (result.flat() as T) : result;
    } catch (error) {
      this.outcomes.push("rollback");
      throw error;
    }
  }

  rollback(): never {
    throw new Error("native rollback");
  }
}

const command: BookingCommand = {
  type: "resource.upsert",
  tenantId: "tenant",
  resource: {
    id: "host",
    tenantId: "tenant",
    kind: "person",
    name: "Host",
    defaultScheduleId: null,
    metadata: {},
    archivedAt: null,
    createdAt: "2026-02-10T09:00:00.000Z",
    updatedAt: "2026-02-10T09:00:00.000Z",
  },
};

function joiningAdapter() {
  const query = vi.fn(async (): Promise<{ rows: never[] }> => {
    throw new Error("root query must not run");
  });
  const transaction = vi.fn(async (): Promise<never> => {
    throw new Error("root transaction must not run");
  });

  return { adapter: postgresAdapter({ query, transaction }), query, transaction };
}

describe("createTransactionExecutor (ADR-0016/0020, R3)", () => {
  it("constructs lazily, binds queries on the native transaction and exposes no owner", async () => {
    const native = new NativeTransaction();
    const executor = createTransactionExecutor(native);

    expect(native.execute).not.toHaveBeenCalled();
    expect(executor).not.toHaveProperty("transaction");
    native.execute.mockResolvedValue({ rows: [{ value: "bound" }], rowCount: 1 });

    expect(await executor.query("SELECT $1::text AS value", ["bound"])).toEqual({
      rows: [{ value: "bound" }],
    });
    expect(new PgDialect().sqlToQuery(native.execute.mock.calls[0]![0])).toMatchObject({
      sql: "SELECT $1::text AS value",
      params: ["bound"],
    });
  });

  it("uses fresh native nested transactions for every savepoint depth", async () => {
    const native = new NativeTransaction();
    const executor = createTransactionExecutor(native);
    const token = executor[sqlSession];
    expect(token).toBeDefined();
    expect(token).not.toBe(native);
    expect(Object.isFrozen(token)).toBe(true);
    expect(createTransactionExecutor(new NativeTransaction())[sqlSession]).not.toBe(token);

    await executor.savepoint!(async (first) => {
      expect(first).not.toBe(executor);
      expect(first[sqlSession]).toBe(token);
      await first.query("SELECT 1", []);
      await first.savepoint!(async (second) => {
        expect(second).not.toBe(first);
        expect(second[sqlSession]).toBe(token);
        await second.query("SELECT 2", []);
      });
    });

    const first = native.nested[0]!;
    expect(first.execute).toHaveBeenCalledTimes(2);
    expect(first.nested[0]!.execute).toHaveBeenCalledTimes(1);
    expect(native.outcomes).toEqual(["release"]);
    expect(first.outcomes).toEqual(["release"]);
    expect(
      native.execute.mock.calls.map(([statement]) => new PgDialect().sqlToQuery(statement).sql),
    ).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("boxes callback values, including nested arrays and undefined", async () => {
    const executor = createTransactionExecutor(new NativeTransaction());
    const values = [["one"], ["two"]];

    expect(await executor.savepoint!(async () => values)).toBe(values);
    expect(await executor.savepoint!(async () => undefined)).toBeUndefined();
    expect(await executor.savepoint!(async () => 42)).toBe(42);
  });

  it("lets the native driver roll back callback failures and leaves the caller usable", async () => {
    const native = new NativeTransaction();
    const executor = createTransactionExecutor(native);
    const failure = new BookingError("ADAPTER_ERROR", "Safe callback failure");

    await expect(
      executor.savepoint!(async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(native.outcomes).toEqual(["rollback"]);
    await executor.query("SELECT 1", []);
    expect(native.execute).toHaveBeenCalledTimes(1);
  });

  it.each(["40P01", "40001"])(
    "unwraps native savepoint %s failures without retrying",
    async (code) => {
      const native = new NativeTransaction();
      const failure = Object.assign(new Error("private"), { code });
      native.lifecycleFailure = new DrizzleQueryError("private SQL", ["private value"], failure);
      const callback = vi.fn();

      await expect(createTransactionExecutor(native).savepoint!(callback)).rejects.toBe(failure);
      expect(callback).not.toHaveBeenCalled();
      expect(native.nested).toHaveLength(0);
    },
  );
});

describe("public postgresAdapter with a joined Drizzle executor", () => {
  it("rolls back expected command failures through the native savepoint", async () => {
    const native = new NativeTransaction();
    native.execute.mockResolvedValue({ rows: [{ result: { ok: false, reason: "conflict" } }] });
    const { adapter, query, transaction } = joiningAdapter();

    expect(
      await adapter.execute(command, { transaction: createTransactionExecutor(native) }),
    ).toEqual({
      ok: false,
      reason: "conflict",
    });
    expect(native.outcomes).toEqual(["rollback"]);
    expect(query).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each(["40P01", "40001"])("maps joined %s aborts without retrying", async (code) => {
    const native = new NativeTransaction();
    const failure = Object.assign(new Error("private"), { code });
    native.execute.mockRejectedValue(new DrizzleQueryError("private SQL", [], failure));
    const { adapter, transaction } = joiningAdapter();

    await expect(
      adapter.execute(command, { transaction: createTransactionExecutor(native) }),
    ).rejects.toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED", retryable: true });
    expect(native.execute).toHaveBeenCalledTimes(1);
    expect(native.outcomes).toEqual(["rollback"]);
    expect(transaction).not.toHaveBeenCalled();
  });
});
