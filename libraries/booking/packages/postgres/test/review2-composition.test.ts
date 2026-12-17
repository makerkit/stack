import { BookingError } from "@makerkit/booking";
import type { BookingCommand } from "@makerkit/booking/adapter";
import { describe, expect, it, vi } from "vite-plus/test";
import { postgresAdapter } from "../src/postgres-adapter.ts";
import { executeCommand } from "../src/internal/execute-command.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

const command: BookingCommand = {
  type: "idempotency.purgeExpired",
  tenantId: "a",
  before: "2026-02-01T00:00:00.000Z",
};
const success = { ok: true, replayed: false, bookingId: null, affected: 0 };
const invalidTransaction = {
  code: "VALIDATION_FAILED",
  details: { reason: "invalid_transaction", value: "transaction" },
};

function transport(respond: (sql: string) => unknown = () => ({ rows: [{ result: success }] })) {
  const query = vi.fn(async (sql: string, _params: unknown[]) => respond(sql));
  const transaction = vi.fn();
  const executor: TransactionalSqlExecutor = {
    async query<R>(sql: string, params: unknown[]) {
      return (await query(sql, params)) as { rows: R[] };
    },
    async transaction(fn) {
      transaction();
      return fn(executor);
    },
  };
  return { executor, query, transaction };
}

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// ADR-0016/0020, DEC011(2)/(4).
describe("review 2 composition regressions", () => {
  it("refuses success after a caught query failure outside a savepoint", async () => {
    const t = transport(() => {
      throw { code: "23505", message: "private duplicate" };
    });
    const adapter = postgresAdapter(t.executor);
    await expect(
      adapter.transaction!(async (tx) => {
        await tx.query("bad application write", []).catch(() => {});
        return "must not commit";
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "driver_error" } });
    expect(t.transaction).toHaveBeenCalledOnce();
  });

  it("rejects escaped root and savepoint sessions before querying", async () => {
    const t = transport();
    t.executor.savepoint = async (fn) => fn(t.executor);
    const adapter = postgresAdapter(t.executor);
    const saved: SqlExecutor[] = [];
    await adapter.transaction!(async (tx) => {
      saved.push(tx);
      await tx.savepoint!(async (inner) => {
        saved.push(inner);
      });
      await expect(saved[1]!.query("escaped child", [])).rejects.toMatchObject(invalidTransaction);
    });
    const before = t.query.mock.calls.length;
    for (const tx of saved) {
      await expect(tx.query("escaped", [])).rejects.toMatchObject(invalidTransaction);
    }
    expect(t.query).toHaveBeenCalledTimes(before);
  });

  it.each([undefined, { deferRecurringEvents: true }] as const)(
    "rejects an un-awaited joined command once the callback returns (%j)",
    async (options) => {
      const t = transport();
      const adapter = postgresAdapter(t.executor);
      let late: Promise<unknown> | undefined;
      await adapter.transaction!(async (tx) => {
        late = adapter.execute(command, { transaction: tx });
        void late.catch(() => {});
      }, options);
      await expect(late).rejects.toMatchObject(invalidTransaction);
      expect(t.query.mock.calls.some(([sql]) => sql.includes("execute_command"))).toBe(false);
    },
  );

  it("rejects adapter reads through an expired handle as invalid_transaction", async () => {
    const t = transport(() => ({ rows: [] }));
    const adapter = postgresAdapter(t.executor);
    let saved: SqlExecutor | undefined;
    await adapter.transaction!(async (tx) => {
      saved = tx;
    });
    await expect(
      adapter.read.resources.get({ tenantId: "a", id: "missing" }, { transaction: saved! }),
    ).rejects.toMatchObject(invalidTransaction);
    expect(t.query).not.toHaveBeenCalled();
  });

  it("preserves an application BookingError even after a caught session abort", async () => {
    const t = transport(() => {
      throw { code: "40001" };
    });
    const adapter = postgresAdapter(t.executor);
    const failure = new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "Application error", {
      retryable: true,
    });
    await expect(
      adapter.transaction!(async (tx) => {
        await tx.query("abort", []).catch(() => {});
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(t.transaction).toHaveBeenCalledOnce();
  });

  it("serializes complete joined savepoints on one handle", async () => {
    const t = transport();
    const adapter = postgresAdapter(t.executor);
    await adapter.transaction!(async (tx) => {
      expect(
        await Promise.all([
          adapter.execute(command, { transaction: tx }),
          adapter.execute(command, { transaction: tx }),
        ]),
      ).toEqual([success, success]);
    });
    expect(t.query.mock.calls.map(([sql]) => sql.split(" ")[0])).toEqual([
      "SAVEPOINT",
      "SELECT",
      "RELEASE",
      "SAVEPOINT",
      "SELECT",
      "RELEASE",
    ]);
  });

  it("retries raw commit aborts from the owning driver", async () => {
    const t = transport();
    let attempts = 0;
    const executor: TransactionalSqlExecutor = {
      query: t.executor.query.bind(t.executor),
      async transaction(fn) {
        const value = await fn(t.executor);
        if (++attempts === 1) throw { code: "40001" };
        return value;
      },
    };
    const adapter = postgresAdapter(executor);
    const callback = vi.fn(async () => "committed");
    expect(await adapter.transaction!(callback)).toBe("committed");
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it("finishes a started savepoint before returning its session to the driver", async () => {
    const started = gate();
    const release = gate();
    const statements: string[] = [];
    const session: SqlExecutor = {
      async query<R>(sql: string) {
        statements.push(sql.split(" ")[0]!);
        if (sql.startsWith("SAVEPOINT")) {
          started.resolve();
          await release.promise;
        }
        return { rows: [] as R[] };
      },
    };
    const executor: TransactionalSqlExecutor = {
      query: session.query.bind(session),
      async transaction(fn) {
        const result = await fn(session);
        statements.push("COMMIT");
        return result;
      },
    };
    const adapter = postgresAdapter(executor);
    let late: Promise<unknown> | undefined;
    const composition = adapter.transaction!(async (tx) => {
      late = adapter.execute(command, { transaction: tx });
      void late.catch(() => {});
      await started.promise;
    });
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(statements).toEqual(["SAVEPOINT"]);
    release.resolve();
    await composition;
    await expect(late).rejects.toMatchObject(invalidTransaction);
    expect(statements).toEqual(["SAVEPOINT", "ROLLBACK", "RELEASE", "COMMIT"]);
  });

  it("does not multiply retries from an owned command outside the tracked session", async () => {
    const t = transport((sql) => {
      if (sql.includes("execute_command")) throw { code: "40001" };
      return { rows: [] };
    });
    const adapter = postgresAdapter(t.executor);
    const callback = vi.fn(async () => adapter.execute(command));
    await expect(adapter.transaction!(callback)).rejects.toMatchObject({
      code: "CONCURRENCY_RETRY_EXHAUSTED",
    });
    expect(callback).toHaveBeenCalledOnce();
    expect(t.transaction).toHaveBeenCalledTimes(4);
  });

  it.each([new Error("application secret"), { code: "40001", application: true }, "app failure"])(
    "preserves callback errors unchanged %#",
    async (failure) => {
      const t = transport();
      const adapter = postgresAdapter(t.executor);
      await expect(
        adapter.transaction!(async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(t.transaction).toHaveBeenCalledOnce();
    },
  );

  it("ignores schema, sleep and jitter injected through caller options", async () => {
    let attempts = 0;
    const t = transport((sql) => {
      if (sql.includes("execute_command") && ++attempts === 1) throw { code: "40001" };
      return { rows: [{ result: success }] };
    });
    const adapter = postgresAdapter(t.executor, { schema: "Configured" });
    const sleep = vi.fn(async () => {});
    const jitter = vi.fn(() => 0);
    await adapter.execute(command, { schema: "Injected", sleep, jitter } as {
      transaction?: SqlExecutor;
    });
    expect(t.query.mock.calls.every(([sql]) => sql.includes('"Configured"'))).toBe(true);
    expect(sleep).not.toHaveBeenCalled();
    expect(jitter).not.toHaveBeenCalled();
  });

  it.each([
    { code: "22023", message: "command_invalid", reason: "command_invalid" },
    {
      code: "PBC02",
      message: "idempotency_hash_version_unsupported",
      reason: "idempotency_hash_version_unsupported",
    },
    { code: "PBC02", message: "idempotency_state_invalid", reason: "idempotency_state_invalid" },
  ])("maps documented command SQL errors: $reason", async ({ code, message, reason }) => {
    const t = transport(() => {
      throw { code, message };
    });
    await expect(executeCommand(t.executor, command)).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason },
    });
  });
});
