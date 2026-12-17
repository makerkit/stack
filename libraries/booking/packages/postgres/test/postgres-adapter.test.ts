import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { BookingError } from "@makerkit/booking";
import { BOOKING_COMMAND_TYPES } from "@makerkit/booking/adapter";
import type { BookingAdapter, BookingCommand, BookingReads } from "@makerkit/booking/adapter";
import type { Pool } from "pg";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import { postgresAdapter } from "../src/index.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

const command: BookingCommand = {
  type: "idempotency.purgeExpired",
  tenantId: "a",
  before: "2026-02-01T00:00:00.000Z",
};
const success = { ok: true, replayed: false, bookingId: null, affected: 0 };

function recording(respond: (sql: string) => unknown = () => ({ rows: [] })) {
  const query = vi.fn(async (sql: string, _params: unknown[]) => respond(sql));
  const executor: SqlExecutor = {
    async query<R>(sql: string, params: unknown[]): Promise<{ rows: R[] }> {
      return (await query(sql, params)) as { rows: R[] };
    },
  };
  return { executor, query };
}

function owned(session: SqlExecutor) {
  const transaction = vi.fn(async (fn: (tx: SqlExecutor) => Promise<unknown>) => fn(session));
  const executor: TransactionalSqlExecutor = {
    query: session.query.bind(session),
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return (await transaction(fn)) as T;
    },
  };
  return { executor, transaction };
}

async function allReads(read: BookingReads<SqlExecutor>, transaction?: SqlExecutor) {
  const options = transaction === undefined ? {} : { transaction };
  const get = { tenantId: "a", id: "missing" };
  const list = { tenantId: "a", limit: 10 };
  expect(await read.resources.get(get, options)).toBeNull();
  expect(await read.resources.list(list, options)).toEqual({ items: [], nextCursor: null });
  expect(await read.schedules.get(get, options)).toBeNull();
  expect(await read.schedules.list(list, options)).toEqual({ items: [], nextCursor: null });
  expect(await read.bookingTypes.get(get, options)).toBeNull();
  expect(await read.bookingTypes.list(list, options)).toEqual({ items: [], nextCursor: null });
  expect(await read.bookings.get(get, options)).toBeNull();
  expect(await read.bookings.list(list, options)).toEqual({ items: [], nextCursor: null });
  expect(
    await read.bookings.findBlocking(
      { tenantId: "a", resourceIds: ["r"], range: { startMs: 0, endMs: 1 } },
      options,
    ),
  ).toEqual({ blocked: [] });
  expect(await read.events.list({ tenantId: "a", bookingId: "b" }, options)).toEqual({
    events: [],
  });
  expect(await read.idempotency.find({ tenantId: "a", scope: "s", key: "k" }, options)).toBeNull();
}

function commandInventory(): BookingCommand[] {
  const at = "2026-02-10T09:00:00.000Z";
  const identity = { id: "entity", tenantId: "a", name: "Name", createdAt: at, updatedAt: at };
  const event = {
    id: "event",
    tenantId: "a",
    bookingId: "entity",
    type: "created" as const,
    at,
    payload: { v: 1 },
  };
  const times = { startsAt: at, endsAt: "2026-02-10T09:30:00.000Z" };
  const booking = {
    ...identity,
    ...times,
    bookingTypeId: "type",
    status: "confirmed" as const,
    version: 1,
    metadata: {},
    cancellation: null,
    allocations: [],
    attendees: [],
  };

  return [
    { type: "booking.create", tenantId: "a", idempotency: null, booking, event },
    {
      type: "booking.createRoundRobin",
      tenantId: "a",
      expectedBookingTypeVersion: 1,
      idempotency: null,
      booking,
      event,
    },
    {
      type: "booking.reschedule",
      tenantId: "a",
      idempotency: null,
      bookingId: "entity",
      expectedVersion: 1,
      ...times,
      allocations: [],
      event,
    },
    {
      type: "booking.setStatus",
      tenantId: "a",
      idempotency: null,
      bookingId: "entity",
      expectedVersion: 1,
      status: "cancelled",
      blocking: false,
      cancellation: null,
      event,
    },
    {
      type: "resource.upsert",
      tenantId: "a",
      resource: {
        ...identity,
        kind: "person",
        defaultScheduleId: null,
        metadata: {},
        archivedAt: null,
      },
    },
    {
      type: "schedule.upsert",
      tenantId: "a",
      schedule: { ...identity, resourceId: null, timeZone: "UTC", rules: [], overrides: [] },
    },
    { type: "schedule.delete", tenantId: "a", scheduleId: "entity" },
    {
      type: "schedule.setOverrides",
      updatedAt: "2030-02-01T00:00:00.123Z",
      tenantId: "a",
      scheduleId: "entity",
      overrides: [],
    },
    {
      type: "bookingType.upsert",
      tenantId: "a",
      bookingType: {
        ...identity,
        slug: null,
        durationMinutes: 30,
        slotIntervalMinutes: 30,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
        minNoticeMinutes: 0,
        bookingWindow: { kind: "rolling", days: 30 },
        assignments: [],
        metadata: {},
        archivedAt: null,
      },
    },
    command,
  ];
}

// ADR-0016/0020, R3/R5.
describe("postgresAdapter", () => {
  it("infers invariant executor transaction types and rejects variance escapes", () => {
    const root = owned(recording().executor);
    const joining = postgresAdapter(root.executor);
    const nonjoining = postgresAdapter(recording().executor);
    expectTypeOf(joining).toEqualTypeOf<BookingAdapter<SqlExecutor>>();
    expectTypeOf(nonjoining).toEqualTypeOf<BookingAdapter<never>>();
    expectTypeOf(nonjoining).not.toExtend<BookingAdapter<SqlExecutor>>();
    expectTypeOf(joining).not.toExtend<BookingAdapter<never>>();
    const poolFactory = (pool: Pool) => postgresAdapter(fromPg(pool));
    expectTypeOf<ReturnType<typeof poolFactory>>().toEqualTypeOf<BookingAdapter<SqlExecutor>>();
  });

  it("constructs lazily with stable identity and runtime capabilities", () => {
    const session = recording();
    const root = owned(session.executor);
    const adapter = postgresAdapter(root.executor);
    expect(adapter.id).toBe("postgres");
    expect(adapter.contractVersion).toBe(1);
    expect(adapter.capabilities.joinTransaction).toBe(true);
    expect(typeof adapter.transaction).toBe("function");
    expect(root.transaction).not.toHaveBeenCalled();
    expect(session.query).not.toHaveBeenCalled();
    const queryOnly = postgresAdapter(session.executor);
    expect(queryOnly.capabilities.joinTransaction).toBe(false);
    expect(queryOnly.capabilities.recurringBookings).toBeUndefined();
    expect(typeof queryOnly.transaction).toBe("undefined");
    // Optional transaction typing is conservative; runtime follows the actual method.
    const optional: SqlExecutor = root.executor;
    expect(postgresAdapter(optional).capabilities.joinTransaction).toBe(true);
  });

  it.each([null, {}, { executor: {} }, { query: true }, { query() {}, transaction: true }])(
    "rejects invalid source %j",
    (input) => {
      expect(() => postgresAdapter(input as unknown as SqlExecutor)).toThrowError(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: { reason: "invalid_source", value: expect.any(String) },
        }),
      );
    },
  );

  it.each([null, {}, { now: true }])("rejects invalid clock %j before any I/O", (clock) => {
    const session = recording();
    expect(() =>
      postgresAdapter(session.executor, { clock: clock as unknown as { now(): Date } }),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_clock", value: "clock" },
      }),
    );
    expect(session.query).not.toHaveBeenCalled();
  });

  it("sends the injected clock with commands and time-based reads, never reading it at construction", async () => {
    const now = vi.fn(() => new Date("2099-01-02T08:55:00.000Z"));
    const session = recording((sql) => ({
      rows: sql.includes("execute_command") ? [{ result: success }] : [],
    }));
    const adapter = postgresAdapter(session.executor, { clock: { now } });
    expect(now).not.toHaveBeenCalled();

    await adapter.execute(command);
    const [commandSql, commandParams] = session.query.mock.calls.at(-1)!;
    expect(commandSql).toContain("execute_command");
    expect(JSON.parse(String(commandParams[0]))).toMatchObject({
      v: 10,
      now: "2099-01-02T08:55:00.000Z",
    });

    await adapter.read.bookings.listDueHolds!({ tenantId: "a", limit: 10 });
    await adapter.read.idempotency.find({ tenantId: "a", scope: "s", key: "k" });
    for (const [sql, params] of session.query.mock.calls.slice(-2)) {
      expect(sql).not.toContain("statement_timestamp");
      expect(params).toContain("2099-01-02T08:55:00.000Z");
    }
    expect(now).toHaveBeenCalledTimes(3);
  });

  it("refuses clocked decisions on a query-only executor before an irreversible write", async () => {
    const session = recording(() => ({ rows: [{ result: success }] }));
    const adapter = postgresAdapter(session.executor, { clock: { now: () => new Date(0) } });
    const command = commandInventory().find((item) => item.type === "booking.setStatus")!;
    await expect(
      adapter.execute({
        ...command,
        status: "confirmed",
        blocking: true,
        cancellation: null,
        holdAction: "confirm",
        event: { ...command.event, type: "confirmed" },
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "transaction_unsupported" },
    });
    expect(session.query).not.toHaveBeenCalled();
  });

  it("samples the clock again on a retry without rereading mutable caller input", async () => {
    const now = vi.fn().mockReturnValueOnce(new Date(1000)).mockReturnValue(new Date(2000));
    const input = { ...command };
    const session = recording(() => ({ rows: [{ result: success }] }));
    const root = owned(session.executor);
    session.query.mockImplementationOnce(async () => {
      input.tenantId = "other";
      throw { code: "40001" };
    });
    await postgresAdapter(root.executor, { clock: { now } }).execute(input);
    expect(JSON.parse(String(session.query.mock.calls[1]![1][0]))).toMatchObject({
      tenantId: "a",
      now: "1970-01-01T00:00:02.000Z",
    });
  });

  it("lets the database clock decide without an injected clock", async () => {
    const session = recording((sql) => ({
      rows: sql.includes("execute_command") ? [{ result: success }] : [],
    }));
    const adapter = postgresAdapter(session.executor);
    await adapter.execute(command);
    const encoded = JSON.parse(String(session.query.mock.calls.at(-1)![1][0]));
    expect(encoded.v).toBe(1);
    expect(encoded).not.toHaveProperty("now");

    await adapter.read.bookings.listDueHolds!({ tenantId: "a", limit: 10 });
    await adapter.read.idempotency.find({ tenantId: "a", scope: "s", key: "k" });
    for (const [sql] of session.query.mock.calls.slice(-2)) {
      expect(sql).toContain("statement_timestamp()");
    }
  });

  it("reports a clock that returns no valid Date as invalid_clock", async () => {
    const session = recording();
    const adapter = postgresAdapter(session.executor, {
      clock: { now: () => "2099-01-02T08:55:00.000Z" as unknown as Date },
    });
    await expect(adapter.execute(command)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_clock", value: "clock_result" },
    });
    expect(session.query).not.toHaveBeenCalled();
  });

  it("validates schema before any I/O", () => {
    const session = recording();
    expect(() => postgresAdapter(session.executor, { schema: "public" })).toThrowError(
      expect.objectContaining({ code: "VALIDATION_FAILED" }),
    );
    expect(session.query).not.toHaveBeenCalled();
  });

  it("routes all reads through root and supplied transaction with custom schema", async () => {
    const rootSession = recording();
    const root = owned(rootSession.executor);
    const adapter = postgresAdapter(root.executor, { schema: "Custom" });
    await allReads(adapter.read);
    expect(rootSession.query).toHaveBeenCalledTimes(11);
    const session = recording();
    await allReads(adapter.read, session.executor);
    expect(session.query).toHaveBeenCalledTimes(11);
    expect(rootSession.query).toHaveBeenCalledTimes(11);
    for (const [sql, params] of session.query.mock.calls) {
      expect(sql).toContain('"Custom".');
      expect(params).toContain("a");
    }
  });

  it("rejects unsupported and malformed transaction options before I/O", async () => {
    const session = recording();
    const adapter = postgresAdapter(session.executor) as unknown as BookingAdapter<SqlExecutor>;
    await expect(adapter.execute(command, { transaction: session.executor })).rejects.toMatchObject(
      { code: "VALIDATION_FAILED", details: { reason: "transaction_unsupported" } },
    );
    await expect(
      adapter.read.resources.get({ tenantId: "a", id: "r" }, { transaction: session.executor }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const joining = postgresAdapter(owned(session.executor).executor);
    await expect(
      joining.execute(command, { transaction: {} as SqlExecutor }),
    ).rejects.toMatchObject({ details: { reason: "invalid_transaction" } });
    expect(session.query).not.toHaveBeenCalled();
  });

  it("forwards the complete current command inventory without changing payloads", async () => {
    const session = recording(() => ({ rows: [{ result: success }] }));
    const adapter = postgresAdapter(session.executor);
    const commands = commandInventory();
    expect(commands.map((item) => item.type)).toEqual([...BOOKING_COMMAND_TYPES]);

    for (const item of commands) {
      expect(await adapter.execute(item)).toEqual(success);
      const [, params] = session.query.mock.calls.at(-1)!;
      expect(JSON.parse(String(params[0]))).toEqual({
        v: item.type === "booking.createRoundRobin" ? 2 : 1,
        ...item,
      });
    }
  });

  it("constructs over a pool without borrowing or querying", () => {
    const query = vi.fn();
    const connect = vi.fn();
    const pool = { query, connect } as unknown as Pool;
    expect(postgresAdapter(fromPg(pool)).capabilities.joinTransaction).toBe(true);
    expect(query).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("wires standalone and joined commands", async () => {
    const session = recording(() => ({ rows: [{ result: success }] }));
    expect(await postgresAdapter(session.executor).execute(command)).toEqual(success);
    const root = owned(session.executor);
    const adapter = postgresAdapter(root.executor, { schema: "Custom" });
    expect(await adapter.execute(command)).toEqual(success);
    expect(root.transaction).toHaveBeenCalledOnce();
    expect(await adapter.execute(command, { transaction: session.executor })).toEqual(success);
    expect(root.transaction).toHaveBeenCalledOnce();
    expect(session.query.mock.calls.some(([sql]) => sql.startsWith("SAVEPOINT"))).toBe(true);
    expect(session.query.mock.calls.some(([sql]) => sql.includes('"Custom".execute_command'))).toBe(
      true,
    );
  });

  it.each(["command", "read", "caught read", "direct"])(
    "retries the whole callback after a %s abort",
    async (path) => {
      let failures = 1;
      const session = recording((sql) => {
        if (sql.startsWith("select") || sql.startsWith("SELECT")) {
          if (failures-- > 0) throw { code: "40001", message: "private" };
        }
        return { rows: sql.includes("execute_command") ? [{ result: success }] : [] };
      });
      const root = owned(session.executor);
      const adapter = postgresAdapter(root.executor);
      const fn = vi.fn(async (transaction: SqlExecutor) => {
        if (path === "command") return adapter.execute(command, { transaction });
        if (path === "direct") return transaction.query("SELECT 1", []);
        const result = adapter.read.resources.get({ tenantId: "a", id: "r" }, { transaction });
        if (path === "caught read") return result.catch(() => null);
        return result;
      });
      await adapter.transaction!(fn);
      expect(fn).toHaveBeenCalledTimes(2);
      expect(root.transaction).toHaveBeenCalledTimes(2);
    },
  );

  it("preserves cleanup failures and application callback exceptions", async () => {
    const root = owned(recording().executor);
    const adapter = postgresAdapter(root.executor);
    const cleanup = new BookingError("ADAPTER_ERROR", "Cleanup failed", {
      details: { reason: "transaction_cleanup_failed", value: "rollback" },
    });
    await expect(
      adapter.transaction!(async () => {
        throw cleanup;
      }),
    ).rejects.toBe(cleanup);
    const applicationError = new Error("private");
    await expect(
      adapter.transaction!(async () => {
        throw applicationError;
      }),
    ).rejects.toBe(applicationError);
    expect(root.transaction).toHaveBeenCalledTimes(2);
  });
});
