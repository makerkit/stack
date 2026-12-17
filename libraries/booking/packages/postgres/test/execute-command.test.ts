import { BookingError } from "@makerkit/booking";
import type { BookingCommand } from "@makerkit/booking/adapter";
import { describe, expect, it, vi } from "vite-plus/test";
import { executeCommand, runOwnedTransaction } from "../src/internal/execute-command.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

const command: BookingCommand = {
  type: "idempotency.purgeExpired",
  tenantId: "a",
  before: "2026-02-01T00:00:00.000Z",
};
const success = { ok: true, replayed: false, bookingId: null, affected: 0 };

function recordingExecutor(
  respond: (sql: string) => unknown = () => ({ rows: [{ result: success }] }),
) {
  const query = vi.fn(async (sql: string, _params: unknown[]) => respond(sql));
  const executor: SqlExecutor = {
    async query<R>(sql: string, params: unknown[]): Promise<{ rows: R[] }> {
      return (await query(sql, params)) as { rows: R[] };
    },
  };
  return { executor, query };
}

function ownedExecutor(session: SqlExecutor) {
  const transaction = vi.fn(async (fn: (tx: SqlExecutor) => Promise<unknown>) => fn(session));
  const executor: TransactionalSqlExecutor = {
    query: session.query.bind(session),
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return (await transaction(fn)) as T;
    },
  };
  return { executor, transaction };
}

// ADR-0003/0015/0020; R3, EC010/EC011.
describe("command transaction ownership", () => {
  it("binds encoded JSON and a quoted schema in one standalone atomic statement", async () => {
    const { executor, query } = recordingExecutor();
    expect(await executeCommand(executor, command, { schema: "Custom" })).toEqual(success);
    expect(query.mock.calls).toEqual([
      [
        'SELECT "Custom".execute_command($1::text::jsonb) AS result',
        [JSON.stringify({ v: 1, ...command })],
      ],
    ]);
  });

  it("uses only the owned transaction session and waits for commit", async () => {
    const session = recordingExecutor();
    const root = recordingExecutor(() => {
      throw new Error("root must not query");
    });
    let committed = false;
    const executor: TransactionalSqlExecutor = {
      query: root.executor.query.bind(root.executor),
      async transaction(fn) {
        const result = await fn(session.executor);
        committed = true;
        return result;
      },
    };
    expect(await executeCommand(executor, command)).toEqual(success);
    expect(committed).toBe(true);
    expect(session.query).toHaveBeenCalledOnce();
    expect(root.query).not.toHaveBeenCalled();
  });

  it.each(["40P01", "40001"])(
    "retries complete owned %s aborts with bounded backoff",
    async (code) => {
      let calls = 0;
      const session = recordingExecutor(() => {
        calls++;
        if (calls < 3) throw { code, message: "private" };
        return { rows: [{ result: success }] };
      });
      const owned = ownedExecutor(session.executor);
      const sleep = vi.fn(async () => {});
      expect(await executeCommand(owned.executor, command, { sleep, jitter: () => 0.5 })).toEqual(
        success,
      );
      expect(owned.transaction).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls).toEqual([[15], [30]]);
    },
  );

  it.each(["40P01", "40001"])("exhausts %s after three owned attempts", async (code) => {
    const session = recordingExecutor(() => {
      throw { code };
    });
    const owned = ownedExecutor(session.executor);
    const sleep = vi.fn(async () => {});
    await expect(
      executeCommand(owned.executor, command, { sleep, jitter: () => 1 }),
    ).rejects.toMatchObject({
      code: "CONCURRENCY_RETRY_EXHAUSTED",
      retryable: true,
      details: { reason: "transaction_retry_exhausted", value: "transaction" },
    });
    expect(owned.transaction).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[20], [40]]);
  });

  it.each([-10, Number.NaN, 10])("bounds injected jitter %s", async (jitter) => {
    let attempts = 0;
    const session = recordingExecutor();
    const owned = ownedExecutor(session.executor);
    const sleep = vi.fn(async () => {});
    await runOwnedTransaction(
      owned.executor,
      async () => {
        attempts++;
        if (attempts === 1) throw { code: "40001" };
        return "done";
      },
      { sleep, jitter: () => jitter },
    );
    expect(sleep.mock.calls).toEqual([[jitter === 10 ? 20 : 10]]);
  });

  it("retries the complete composition when a joined command surfaces an abort", async () => {
    let calls = 0;
    const session = recordingExecutor((sql) => {
      if (sql.startsWith("SELECT") && ++calls === 1) throw { code: "40001" };
      return { rows: [{ result: success }] };
    });
    const owned = ownedExecutor(session.executor);
    const precedingRead = vi.fn(async () => {});
    const sleep = vi.fn(async () => {});
    const result = await runOwnedTransaction(
      owned.executor,
      async (transaction) => {
        await precedingRead();
        return executeCommand(owned.executor, command, { transaction });
      },
      { sleep },
    );
    expect(result).toEqual(success);
    expect(owned.transaction).toHaveBeenCalledTimes(2);
    expect(precedingRead).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it("uses the default sleep and jitter for owned retries", async () => {
    let attempts = 0;
    const owned = ownedExecutor(recordingExecutor().executor);
    expect(
      await runOwnedTransaction(owned.executor, async () => {
        if (++attempts === 1) throw { code: "40P01" };
        return "done";
      }),
    ).toBe("done");
  });

  it.each(["08006", "23503", "unknown"])(
    "never retries %s or uncertain commit outcomes",
    async (code) => {
      const owned = ownedExecutor(recordingExecutor().executor);
      owned.transaction.mockRejectedValue({ code, message: "secret SQL/connection" });
      await expect(executeCommand(owned.executor, command)).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "driver_error" },
      });
      expect(owned.transaction).toHaveBeenCalledOnce();
    },
  );

  it("retries definite aborts raised at commit", async () => {
    const owned = ownedExecutor(recordingExecutor().executor);
    owned.transaction.mockRejectedValueOnce({ code: "40001" });
    const sleep = vi.fn(async () => {});
    expect(await executeCommand(owned.executor, command, { sleep })).toEqual(success);
    expect(owned.transaction).toHaveBeenCalledTimes(2);
  });

  it("preserves cleanup errors without retrying", async () => {
    const owned = ownedExecutor(recordingExecutor().executor);
    const error = new BookingError("ADAPTER_ERROR", "Cleanup failed.", {
      details: { reason: "transaction_cleanup_failed", value: "rollback" },
    });
    owned.transaction.mockRejectedValue(error);
    await expect(executeCommand(owned.executor, command)).rejects.toBe(error);
    expect(owned.transaction).toHaveBeenCalledOnce();
  });

  it("does not retry a nonretryable application error during composition", async () => {
    const owned = ownedExecutor(recordingExecutor().executor);
    const error = new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "Application error.");
    await expect(
      runOwnedTransaction(owned.executor, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(owned.transaction).toHaveBeenCalledOnce();
  });

  it("does not retry query-only transaction aborts", async () => {
    const session = recordingExecutor(() => {
      throw { code: "40001" };
    });
    await expect(executeCommand(session.executor, command)).rejects.toMatchObject({
      code: "CONCURRENCY_RETRY_EXHAUSTED",
      retryable: true,
    });
    expect(session.query).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "validates codec errors before transaction work (joined=%s)",
    async (joined) => {
      const session = recordingExecutor();
      const owned = ownedExecutor(session.executor);
      await expect(
        executeCommand(
          owned.executor,
          { ...command, before: "invalid" },
          joined ? { transaction: session.executor } : {},
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(session.query).not.toHaveBeenCalled();
      expect(owned.transaction).not.toHaveBeenCalled();
    },
  );

  it("rejects an invalid schema before opening a transaction", async () => {
    const owned = ownedExecutor(recordingExecutor().executor);
    await expect(
      executeCommand(owned.executor, command, { schema: "public" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(owned.transaction).not.toHaveBeenCalled();
  });
});

describe("joined command savepoints", () => {
  function joined(respond: (sql: string) => unknown) {
    const session = recordingExecutor(respond);
    const root = ownedExecutor(recordingExecutor().executor);
    return {
      ...session,
      root,
      run: () => executeCommand(root.executor, command, { transaction: session.executor }),
    };
  }

  function statements(query: ReturnType<typeof recordingExecutor>["query"]): string[] {
    return query.mock.calls.map(([sql]) => sql.split(" ")[0]!);
  }

  it("releases a unique generated savepoint on success without owning the session", async () => {
    const test = joined(() => ({ rows: [{ result: success }] }));
    expect(await test.run()).toEqual(success);
    expect(await test.run()).toEqual(success);
    expect(statements(test.query)).toEqual([
      "SAVEPOINT",
      "SELECT",
      "RELEASE",
      "SAVEPOINT",
      "SELECT",
      "RELEASE",
    ]);
    const first = test.query.mock.calls[0]![0];
    const second = test.query.mock.calls[3]![0];
    expect(first).toMatch(/^SAVEPOINT "booking_command_\d+"$/);
    expect(first).not.toBe(second);
    expect(test.root.transaction).not.toHaveBeenCalled();
  });

  it.each(["conflict", "version_mismatch", "idempotency_mismatch", "not_found"])(
    "rolls back %s results",
    async (reason) => {
      const result = { ok: false, reason };
      const test = joined(() => ({ rows: [{ result }] }));
      expect(await test.run()).toEqual(result);
      expect(statements(test.query)).toEqual(["SAVEPOINT", "SELECT", "ROLLBACK", "RELEASE"]);
      const name = test.query.mock.calls[0]![0].slice("SAVEPOINT ".length);
      expect(test.query.mock.calls[2]![0]).toBe(`ROLLBACK TO SAVEPOINT ${name}`);
      expect(test.query.mock.calls[3]![0]).toBe(`RELEASE SAVEPOINT ${name}`);
    },
  );

  it.each(["40P01", "40001", "23503"])("rolls back %s without joined retries", async (code) => {
    const test = joined((sql) => {
      if (sql.startsWith("SELECT")) throw { code, message: "private" };
      return { rows: [] };
    });
    await expect(test.run()).rejects.toMatchObject({
      code: code === "23503" ? "ADAPTER_ERROR" : "CONCURRENCY_RETRY_EXHAUSTED",
      retryable: code !== "23503",
    });
    expect(statements(test.query)).toEqual(["SAVEPOINT", "SELECT", "ROLLBACK", "RELEASE"]);
  });

  it.each([
    { code: "23P01", constraint: "allocations_no_overlap" },
    { code: "23P01", constraint_name: "allocations_no_overlap" },
  ])("maps only normalized allocation conflicts after rollback %#", async (error) => {
    const test = joined((sql) => {
      if (sql.startsWith("SELECT")) throw error;
      return { rows: [] };
    });
    expect(await test.run()).toEqual({ ok: false, reason: "conflict" });
    expect(statements(test.query)).toEqual(["SAVEPOINT", "SELECT", "ROLLBACK", "RELEASE"]);
  });

  it.each([
    { rows: [] },
    { rows: [{ result: null }] },
    { rows: [{ result: success }, { result: success }] },
  ])("rolls back invalid result rows %#", async ({ rows }) => {
    const test = joined(() => ({ rows }));
    await expect(test.run()).rejects.toMatchObject({
      details: { reason: "command_result_invalid" },
    });
    expect(statements(test.query)).toEqual(["SAVEPOINT", "SELECT", "ROLLBACK", "RELEASE"]);
  });

  it.each(["ROLLBACK", "RELEASE"])(
    "sanitizes %s cleanup failures and never returns success",
    async (operation) => {
      const test = joined((sql) => {
        if (sql.startsWith(operation)) throw { code: "40001", message: "secret" };
        return { rows: [{ result: { ok: false, reason: "conflict" } }] };
      });
      await expect(test.run()).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        retryable: false,
        details: { reason: "transaction_cleanup_failed", value: "savepoint" },
      });
    },
  );

  it("does not return success when release fails", async () => {
    const test = joined((sql) => {
      if (sql.startsWith("RELEASE")) throw new Error("secret");
      return { rows: [{ result: success }] };
    });
    await expect(test.run()).rejects.toMatchObject({
      details: { reason: "transaction_cleanup_failed" },
    });
    expect(statements(test.query)).toEqual(["SAVEPOINT", "SELECT", "RELEASE"]);
  });

  it("sanitizes a savepoint creation failure without attempting nonexistent cleanup", async () => {
    const test = joined(() => {
      throw new Error("private");
    });
    await expect(test.run()).rejects.toMatchObject({ details: { reason: "driver_error" } });
    expect(statements(test.query)).toEqual(["SAVEPOINT"]);
  });

  it("overrides a driver failure when rollback fails", async () => {
    const test = joined((sql) => {
      if (sql.startsWith("SELECT") || sql.startsWith("ROLLBACK")) throw { code: "40001" };
      return { rows: [] };
    });
    await expect(test.run()).rejects.toMatchObject({
      details: { reason: "transaction_cleanup_failed" },
    });
    expect(statements(test.query)).toEqual(["SAVEPOINT", "SELECT", "ROLLBACK"]);
  });
});

// Drivers such as postgres.js fail a whole transaction after any failed query unless it
// ran in the driver's own savepoint, so a supplied savepoint() replaces manual SQL.
describe("joined commands on a driver savepoint", () => {
  function driverSavepointSession(respond: (sql: string) => unknown) {
    const session = recordingExecutor(respond);
    const outcomes: string[] = [];
    const transaction: SqlExecutor = {
      query: session.executor.query.bind(session.executor),
      async savepoint<T>(fn: (savepoint: SqlExecutor) => Promise<T>): Promise<T> {
        try {
          const value = await fn(session.executor);
          outcomes.push("released");
          return value;
        } catch (error) {
          outcomes.push("rolled back");
          throw error;
        }
      },
    };
    const root = ownedExecutor(recordingExecutor().executor);
    const run = () => executeCommand(root.executor, command, { transaction });

    return { ...session, outcomes, run };
  }

  it("releases the driver savepoint on success without manual savepoint SQL", async () => {
    const test = driverSavepointSession(() => ({ rows: [{ result: success }] }));

    expect(await test.run()).toEqual(success);
    expect(test.outcomes).toEqual(["released"]);
    expect(test.query.mock.calls.map(([sql]) => sql.split(" ")[0])).toEqual(["SELECT"]);
  });

  it("rolls the driver savepoint back for an expected failure and still returns it", async () => {
    const failure = { ok: false, reason: "conflict" };
    const test = driverSavepointSession(() => ({ rows: [{ result: failure }] }));

    expect(await test.run()).toEqual(failure);
    expect(test.outcomes).toEqual(["rolled back"]);
  });

  it("rolls the driver savepoint back and sanitizes a driver error", async () => {
    const test = driverSavepointSession(() => {
      throw new Error("driver exploded");
    });

    await expect(test.run()).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "driver_error" },
    });
    expect(test.outcomes).toEqual(["rolled back"]);
  });
});
