import type { BookingCommand } from "@makerkit/booking/adapter";
import { DrizzleQueryError } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { drizzleAdapter } from "../src/index.ts";
import type { DrizzleDatabase } from "../src/index.ts";

const dialect = new PgDialect();
const command: BookingCommand = {
  type: "idempotency.purgeExpired",
  tenantId: "tenant",
  before: "2026-11-01T00:00:00.123Z",
};
const success = { ok: true, replayed: false, bookingId: null, affected: 3 };
const identity = { tenantId: "tenant", id: "resource" };

class NativeTransaction {
  readonly statements: { sql: string; params: unknown[] }[] = [];
  readonly outcomes: string[] = [];
  execute = vi.fn(async (statement: SQL): Promise<unknown> => {
    const compiled = dialect.sqlToQuery(statement);
    this.statements.push(compiled);

    if (compiled.sql.includes("execute_command")) return { rows: [{ result: success }] };

    return { rows: [] };
  });

  async transaction<T>(fn: (tx: NativeTransaction) => Promise<T>): Promise<T> {
    this.outcomes.push("begin");

    try {
      const result = await fn(this);
      this.outcomes.push("commit");

      return result;
    } catch (error) {
      this.outcomes.push("rollback");
      throw error;
    }
  }

  rollback(): never {
    throw new Error("Native rollback");
  }
}

function rootDatabase() {
  const native = new NativeTransaction();
  const database = {
    execute: vi.fn(async (_statement: SQL): Promise<unknown> => ({ rows: [] })),
    transaction: <T>(fn: (tx: NativeTransaction) => Promise<T>) => native.transaction(fn),
  } satisfies DrizzleDatabase<NativeTransaction>;
  vi.spyOn(database, "transaction");

  return { native, database };
}

// ADR-0016/0020; R3/R5/R6, EC008/009/010/012/014/015/018.
// Original transport fixtures.
describe("US008 public Drizzle factory", () => {
  it("constructs without I/O and exposes the joining adapter with composition", () => {
    const { database } = rootDatabase();
    const getter = vi.fn(() => database);
    const adapter = drizzleAdapter(getter);

    expect(adapter.id).toBe("drizzle-pg");
    expect(adapter.contractVersion).toBe(1);
    expect(adapter.capabilities).toEqual({
      joinTransaction: true,
      roundRobin: true,
      historicalRoundRobin: true,
      bookingTransfers: true,
      multiResourceList: true,
      capacity: true,
      holds: true,
      approvals: true,
      bookingLimits: true,
      bookingLimitTimeZones: true,
      recurringBookings: true,
    });
    // transaction(fn) exists since US009, but construction must not start one.
    expect(typeof adapter.transaction).toBe("function");
    expect(getter).not.toHaveBeenCalled();
    expect(database.execute).not.toHaveBeenCalled();
    expect(database.transaction).not.toHaveBeenCalled();
  });

  it("pins a separate getter result for each overlapping root read", async () => {
    const first = rootDatabase();
    const second = rootDatabase();
    const getter = vi.fn().mockReturnValueOnce(first.database).mockReturnValueOnce(second.database);
    const adapter = drizzleAdapter<NativeTransaction>(getter);

    await expect(
      Promise.all([adapter.read.resources.get(identity), adapter.read.resources.get(identity)]),
    ).resolves.toEqual([null, null]);
    expect(getter).toHaveBeenCalledTimes(2);
    expect(first.database.execute).toHaveBeenCalledTimes(1);
    expect(second.database.execute).toHaveBeenCalledTimes(1);
    const compiled = dialect.sqlToQuery(first.database.execute.mock.calls[0]![0]);
    expect(compiled.sql).toContain('"booking"."resources"');
    expect(compiled.params).toEqual(["tenant", "resource"]);
  });

  it("delegates commands and ignores caller options other than transaction", async () => {
    const { database, native } = rootDatabase();
    const getter = vi.fn(() => database);
    const adapter = drizzleAdapter(getter, { schema: "Mixed_Booking" });
    const options: { transaction?: NativeTransaction; schema: string; maxAttempts: number } = {
      schema: "attacker",
      maxAttempts: 0,
    };

    await expect(adapter.execute(command, options)).resolves.toEqual(success);
    expect(getter).toHaveBeenCalledTimes(1);
    expect(database.transaction).toHaveBeenCalledTimes(1);
    expect(database.execute).not.toHaveBeenCalled();
    expect(native.statements[0]?.sql).toContain('"Mixed_Booking".execute_command');
    expect(JSON.parse(String(native.statements[0]?.params[0]))).toMatchObject(command);

    await adapter.execute(command, { ...options, transaction: native });
    expect(getter).toHaveBeenCalledTimes(1);
    expect(native.statements[1]?.sql).toContain('"Mixed_Booking".execute_command');
  });

  it.each(["40P01", "40001"])("pins the database across owned %s retries", async (code) => {
    const { database, native } = rootDatabase();
    const getter = vi.fn(() => database);
    native.execute.mockRejectedValueOnce(
      new DrizzleQueryError("private", [], Object.assign(new Error("private"), { code })),
    );

    await expect(drizzleAdapter(getter).execute(command)).resolves.toEqual(success);
    expect(getter).toHaveBeenCalledTimes(1);
    expect(database.transaction).toHaveBeenCalledTimes(2);
    expect(native.outcomes).toEqual(["begin", "rollback", "begin", "commit"]);
  });

  it("joins without resolving the getter and serializes commands on the same handle", async () => {
    const { database } = rootDatabase();
    const getter = vi.fn(() => database);
    const adapter = drizzleAdapter(getter);
    const native = new NativeTransaction();

    await expect(
      Promise.all([
        adapter.execute(command, { transaction: native }),
        adapter.execute(command, { transaction: native }),
      ]),
    ).resolves.toEqual([success, success]);
    await expect(adapter.read.resources.get(identity, { transaction: native })).resolves.toBeNull();
    expect(native.outcomes).toEqual(["begin", "commit", "begin", "commit"]);
    expect(getter).not.toHaveBeenCalled();
    expect(database.execute).not.toHaveBeenCalled();
    expect(database.transaction).not.toHaveBeenCalled();
  });

  it("recovers its joined queue after a rejected savepoint, without retrying", async () => {
    const { database } = rootDatabase();
    const adapter = drizzleAdapter(database);
    const native = new NativeTransaction();
    native.execute.mockRejectedValueOnce({ code: "40001" });
    const failed = adapter.execute(command, { transaction: native });
    const next = adapter.execute(command, { transaction: native });

    await expect(failed).rejects.toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED" });
    await expect(next).resolves.toEqual(success);
    expect(native.outcomes).toEqual(["begin", "rollback", "begin", "commit"]);
    expect(database.transaction).not.toHaveBeenCalled();
  });

  it("pins schema checks through catalog and ledger queries", async () => {
    const { database } = rootDatabase();
    database.execute.mockResolvedValueOnce({
      rows: [
        {
          schema_exists: true,
          ledger_exists: true,
          ledger_columns: 4,
          exclusion_exists: true,
          event_trigger_exists: true,
        },
      ],
    });
    const getter = vi.fn(() => database);

    await expect(
      drizzleAdapter(getter, { schema: "Mixed_Booking" }).checkSchema(),
    ).rejects.toMatchObject({
      code: "SCHEMA_OUTDATED",
      details: { requiredVersion: 3, actualVersion: 0, value: "Mixed_Booking" },
    });
    expect(getter).toHaveBeenCalledTimes(1);
    expect(database.execute).toHaveBeenCalledTimes(2);
    expect(dialect.sqlToQuery(database.execute.mock.calls[1]![0]).sql).toContain(
      '"Mixed_Booking".schema_migrations',
    );
  });

  it.each([null, {}, { execute() {} }, new NativeTransaction()])(
    "rejects malformed or active root sources: %s",
    (source) => {
      expect(() => drizzleAdapter(source as DrizzleDatabase<NativeTransaction>)).toThrow(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: { reason: "invalid_source", value: "db" },
        }),
      );
    },
  );

  it("validates deferred sources at operation time", async () => {
    const adapter = drizzleAdapter<NativeTransaction>(
      () => null as unknown as DrizzleDatabase<NativeTransaction>,
    );

    await expect(adapter.checkSchema()).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_source", value: "db" },
    });
  });

  it.each([null, {}, { execute() {}, transaction() {}, rollback: true }])(
    "rejects malformed transaction options: %s",
    async (transaction) => {
      const { database } = rootDatabase();
      const getter = vi.fn(() => database);
      const adapter = drizzleAdapter(getter);
      const options = { transaction: transaction as unknown as NativeTransaction };

      await expect(adapter.execute(command, options)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_transaction", value: "transaction" },
      });
      await expect(adapter.read.resources.get(identity, options)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_transaction", value: "transaction" },
      });
      expect(getter).not.toHaveBeenCalled();
    },
  );

  it("rejects root databases passed as transactions", async () => {
    const { database } = rootDatabase();
    await expect(
      drizzleAdapter(database).execute(command, {
        transaction: database as unknown as NativeTransaction,
      }),
    ).rejects.toMatchObject({
      details: { reason: "invalid_transaction" },
    });
  });

  it.each(["public", "pg_catalog", "bad;schema", "", "a".repeat(64)])(
    "validates schema %s without resolving a getter",
    (schema) => {
      const { database } = rootDatabase();
      const getter = vi.fn(() => database);

      expect(() => drizzleAdapter(getter, { schema })).toThrow(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: expect.objectContaining({ reason: "invalid_schema" }),
        }),
      );
      expect(getter).not.toHaveBeenCalled();
    },
  );

  it("forwards the clock to the PostgreSQL adapter, validating it without resolving a getter", async () => {
    const { database } = rootDatabase();
    const getter = vi.fn(() => database);
    expect(() => drizzleAdapter(getter, { clock: {} as never })).toThrow(
      expect.objectContaining({ details: { reason: "invalid_clock", value: "clock" } }),
    );
    expect(getter).not.toHaveBeenCalled();
  });
});
