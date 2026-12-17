import { BookingError } from "@makerkit/booking";
import type { BookingCommand } from "@makerkit/booking/adapter";
import { DrizzleQueryError, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { drizzleAdapter } from "../src/drizzle-adapter.ts";

const dialect = new PgDialect();
const command: BookingCommand = {
  type: "idempotency.purgeExpired",
  tenantId: "tenant",
  before: "2026-11-01T00:00:00.123Z",
};
const identity = { tenantId: "tenant", id: "missing" };
const success = { ok: true, replayed: false, bookingId: null, affected: 0 };
const invalidTransaction = {
  code: "VALIDATION_FAILED",
  details: { reason: "invalid_transaction", value: "transaction" },
};

class NativeTransaction {
  readonly events: string[] = [];
  execute = vi.fn(async (statement: SQL): Promise<unknown> => {
    const { sql } = dialect.sqlToQuery(statement);
    this.events.push(sql.includes("execute_command") ? "command" : "read");
    return { rows: sql.includes("execute_command") ? [{ result: success }] : [] };
  });

  async transaction<T>(fn: (tx: NativeTransaction) => Promise<T>): Promise<T> {
    this.events.push("savepoint");
    try {
      const value = await fn(this);
      this.events.push("release");
      return value;
    } catch (error) {
      this.events.push("rollback savepoint");
      throw error;
    }
  }

  rollback(): never {
    throw new Error("rollback");
  }
}

function fixture(configure: (tx: NativeTransaction, attempt: number) => void = () => {}) {
  const transactions: NativeTransaction[] = [];
  const events: string[] = [];
  const database = {
    execute: vi.fn(async (_statement: SQL): Promise<unknown> => ({ rows: [] })),
    async transaction<T>(this: void, fn: (tx: NativeTransaction) => Promise<T>): Promise<T> {
      const native = new NativeTransaction();
      transactions.push(native);
      configure(native, transactions.length);
      try {
        const value = await fn(native);
        events.push("commit");
        return value;
      } catch (error) {
        events.push("rollback");
        throw error;
      }
    },
  };
  const runTransaction = database.transaction;
  const transaction = vi.spyOn(database, "transaction");
  const getter = vi.fn(() => database);
  return {
    adapter: drizzleAdapter<NativeTransaction>(getter),
    database,
    transaction,
    runTransaction,
    getter,
    transactions,
    events,
  };
}

// ADR-0016/0020; R3/R5/R6, EC012/013/014. Original fixtures.
describe("US009 owned Drizzle composition", () => {
  it("passes native handles, preserves arrays and serializes complete savepoints with reads", async () => {
    const f = fixture();
    const result = ["one", "two"];
    await expect(
      f.adapter.transaction!(async (transaction) => {
        expect(transaction).toBe(f.transactions[0]);
        await Promise.all([
          f.adapter.execute(command, { transaction }),
          f.adapter.read.resources.get(identity, { transaction }),
          f.adapter.execute(command, { transaction }),
        ]);
        return result;
      }),
    ).resolves.toBe(result);
    const events = f.transactions[0]!.events;
    expect(events.filter((event) => event !== "read")).toEqual([
      "savepoint",
      "command",
      "release",
      "savepoint",
      "command",
      "release",
    ]);
    expect(events.filter((event) => event === "read")).toHaveLength(1);
    expect([0, 3, 6]).toContain(events.indexOf("read"));
    expect(f.events).toEqual(["commit"]);
    expect(f.getter).toHaveBeenCalledOnce();
    expect(f.database.execute).not.toHaveBeenCalled();
  });

  it.each(["23505", "42P01"])(
    "rejects success after a caught nonretryable read failure %s",
    async (code) => {
      const f = fixture((tx) => tx.execute.mockRejectedValueOnce({ code }));
      await expect(
        f.adapter.transaction!(async (transaction) => {
          await f.adapter.read.resources.get(identity, { transaction }).catch(() => {});
          return "must not commit";
        }),
      ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "driver_error" } });
      expect(f.events).toEqual(["rollback"]);
    },
  );

  it.each(["40P01", "40001"])(
    "replays the whole callback after caught %s on a tracked read",
    async (code) => {
      const f = fixture((tx, attempt) => {
        if (attempt === 1)
          tx.execute.mockRejectedValueOnce(
            new DrizzleQueryError("private", [], Object.assign(new Error("private"), { code })),
          );
      });
      const callback = vi.fn(async (transaction: NativeTransaction) => {
        await f.adapter.read.resources.get(identity, { transaction }).catch(() => {});
        return [1, 2];
      });
      await expect(f.adapter.transaction!(callback)).resolves.toEqual([1, 2]);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(f.events).toEqual(["rollback", "commit"]);
      expect(f.getter).toHaveBeenCalledOnce();
    },
  );

  it("retries tracked command aborts but never retries a joined call within an attempt", async () => {
    const f = fixture((tx) => tx.execute.mockRejectedValueOnce({ code: "40001" }));
    const callback = vi.fn(async (transaction: NativeTransaction) => {
      await expect(f.adapter.execute(command, { transaction })).rejects.toMatchObject({
        code: "CONCURRENCY_RETRY_EXHAUSTED",
      });
      expect(transaction.execute).toHaveBeenCalledOnce();
    });
    await expect(f.adapter.transaction!(callback)).rejects.toMatchObject({
      code: "CONCURRENCY_RETRY_EXHAUSTED",
    });
    expect(callback).toHaveBeenCalledTimes(3);
    expect(f.events).toEqual(["rollback", "rollback", "rollback"]);
  });

  it("permits commit after an ordinary query failure recovered by a command savepoint", async () => {
    const f = fixture((tx) => tx.execute.mockRejectedValueOnce({ code: "23505" }));
    await f.adapter.transaction!(async (transaction) => {
      await expect(f.adapter.execute(command, { transaction })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
      });
      await expect(f.adapter.read.resources.get(identity, { transaction })).resolves.toBeNull();
    });
    expect(f.events).toEqual(["commit"]);
    expect(f.transactions[0]?.events).toEqual(["savepoint", "rollback savepoint", "read"]);
  });

  it.each([
    new Error("application"),
    new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "outside session", { retryable: true }),
    { code: "40001" },
  ])("preserves callback errors without retrying %#", async (failure) => {
    const f = fixture((tx) => tx.execute.mockRejectedValueOnce({ code: "40001" }));
    await expect(
      f.adapter.transaction!(async (transaction) => {
        await f.adapter.read.resources.get(identity, { transaction }).catch(() => {});
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(f.events).toEqual(["rollback"]);
  });

  it.each(["40001", "40P01"])(
    "preserves an application %s error without executing queries or retrying",
    async (code) => {
      const f = fixture();
      const failure = Object.assign(new Error("application"), { code });
      const callback = vi.fn(async () => {
        throw failure;
      });
      await expect(f.adapter.transaction!(callback)).rejects.toBe(failure);
      expect(callback).toHaveBeenCalledOnce();
      expect(f.transactions[0]?.execute).not.toHaveBeenCalled();
    },
  );

  it.each(["40001", "40P01"])(
    "retries a native execute %s on other Drizzle drivers",
    async (code) => {
      const f = fixture((tx, attempt) => {
        if (attempt === 1)
          tx.execute.mockRejectedValueOnce(
            new DrizzleQueryError("private SQL", [], Object.assign(new Error("private"), { code })),
          );
      });
      const callback = vi.fn(async (tx: NativeTransaction) => {
        await tx.execute(sql`SELECT private`);
        return "committed";
      });
      await expect(f.adapter.transaction!(callback)).resolves.toBe("committed");
      expect(callback).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["40001", "40P01"])(
    "replays the whole callback after an untracked query-builder statement aborts with %s",
    async (code) => {
      const f = fixture();
      const callback = vi.fn(async () => {
        // Builder queries reach the session directly, never the tracked `execute`.
        if (callback.mock.calls.length === 1) {
          throw new DrizzleQueryError("private", [], Object.assign(new Error("private"), { code }));
        }

        return "done";
      });

      await expect(f.adapter.transaction!(callback)).resolves.toBe("done");
      expect(callback).toHaveBeenCalledTimes(2);
      expect(f.events).toEqual(["rollback", "commit"]);
    },
  );

  it("sanitizes a callback DrizzleQueryError without exposing SQL or parameters", async () => {
    const f = fixture();
    await expect(
      f.adapter.transaction!(async () => {
        throw new DrizzleQueryError("private SQL", ["private parameter"], new Error("private"));
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "driver_error" } });
    expect(f.events).toEqual(["rollback"]);
  });

  it.each([true, false])("expires saved handles after callback success=%s", async (succeed) => {
    const f = fixture();
    let saved: NativeTransaction | undefined;
    const result = f.adapter.transaction!(async (transaction) => {
      saved = transaction;
      if (!succeed) throw new Error("application");
    });
    await result.catch(() => {});
    await f.adapter.transaction!(async () => {
      await expect(
        f.adapter.read.resources.get(identity, { transaction: saved! }),
      ).rejects.toMatchObject(invalidTransaction);
      await expect(f.adapter.execute(command, { transaction: saved! })).rejects.toMatchObject(
        invalidTransaction,
      );
    });
    expect(saved?.execute).not.toHaveBeenCalled();
    await expect(saved!.execute(sql`SELECT 1`)).rejects.toMatchObject(invalidTransaction);
    await expect(saved!.transaction(async () => {})).rejects.toMatchObject(invalidTransaction);
    expect(saved?.execute).not.toHaveBeenCalled();
  });

  it("isolates concurrent compositions and their getter results", async () => {
    const first = fixture();
    const second = fixture();
    const getter = vi.fn().mockReturnValueOnce(first.database).mockReturnValueOnce(second.database);
    const adapter = drizzleAdapter<NativeTransaction>(getter);
    await Promise.all(
      [1, 2].map(() =>
        adapter.transaction!(async (transaction) => {
          await adapter.execute(command, { transaction });
          await adapter.read.resources.get(identity, { transaction });
        }),
      ),
    );
    expect(getter).toHaveBeenCalledTimes(2);
    expect(first.transactions[0]?.events).toEqual(second.transactions[0]?.events);
    expect(first.transactions[0]?.events).toEqual(["savepoint", "command", "release", "read"]);
  });

  it("rejects an un-awaited command after callback settlement", async () => {
    const f = fixture();
    let late: Promise<unknown> | undefined;
    await expect(
      f.adapter.transaction!(async (transaction) => {
        late = f.adapter.execute(command, { transaction });
        void late.catch(() => {});
      }),
    ).rejects.toMatchObject(invalidTransaction);
    await expect(late).rejects.toMatchObject(invalidTransaction);
    expect(f.transactions[0]?.execute).not.toHaveBeenCalled();
  });

  it("keeps a concurrent read outside a running command savepoint", async () => {
    const f = fixture();
    let start = () => {};
    let finish = () => {};
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await f.adapter.transaction!(async (transaction) => {
      transaction.execute.mockImplementationOnce(async () => {
        transaction.events.push("blocked command");
        start();
        await finished;
        return { rows: [{ result: success }] };
      });
      const writing = f.adapter.execute(command, { transaction });
      await started;
      const reading = f.adapter.read.resources.get(identity, { transaction });
      await Promise.resolve();
      expect(transaction.events).toEqual(["savepoint", "blocked command"]);
      finish();
      await Promise.all([writing, reading]);
      expect(transaction.events).toEqual(["savepoint", "blocked command", "release", "read"]);
    });
  });

  it("does not multiply retries from an independent owned command", async () => {
    const f = fixture((tx) => tx.execute.mockRejectedValue({ code: "40001" }));
    const callback = vi.fn(async () => f.adapter.execute(command));
    await expect(f.adapter.transaction!(callback)).rejects.toMatchObject({
      code: "CONCURRENCY_RETRY_EXHAUSTED",
    });
    expect(callback).toHaveBeenCalledOnce();
    expect(f.transaction).toHaveBeenCalledTimes(4);
  });

  it.each(["40001", "08006"])(
    "handles commit failure %s under the delegated policy",
    async (code) => {
      const f = fixture();
      const run = f.runTransaction;
      f.transaction.mockImplementationOnce(async (fn) => {
        await run(fn);
        throw new DrizzleQueryError("commit", [], Object.assign(new Error("commit"), { code }));
      });
      const callback = vi.fn(async () => [1]);
      if (code === "40001") {
        await expect(f.adapter.transaction!(callback)).resolves.toEqual([1]);
        expect(callback).toHaveBeenCalledTimes(2);
      } else {
        await expect(f.adapter.transaction!(callback)).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
        });
        expect(callback).toHaveBeenCalledOnce();
      }
    },
  );
});
