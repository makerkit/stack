import type { BookingReads } from "@makerkit/booking/adapter";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { describe, expect, it, vi } from "vite-plus/test";
import { createReads } from "../src/internal/reads.ts";

function delegates() {
  const get = () => vi.fn(async () => null);
  const list = () => vi.fn(async () => ({ items: [], nextCursor: null }));

  return {
    resources: { get: get(), list: list() },
    schedules: { get: get(), list: list() },
    bookingTypes: { get: get(), list: list() },
    bookings: {
      get: get(),
      list: list(),
      findBlocking: vi.fn(async () => ({ blocked: [] })),
    },
    events: { list: vi.fn(async () => ({ events: [] })) },
    idempotency: { find: get() },
  } satisfies BookingReads<SqlExecutor>;
}

type NativeTransaction = { id: string };
const getInput = { tenantId: "tenant", id: "entity" };
const listInput = { tenantId: "tenant", cursor: "opaque", limit: 7 };

function testRead<Input, Output>(
  name: string,
  select: (
    reads: BookingReads<NativeTransaction>,
  ) => (input: Input, options?: { transaction?: NativeTransaction }) => Promise<Output>,
  input: Input,
  selectSpy: (reads: ReturnType<typeof delegates>) => ReturnType<typeof vi.fn>,
) {
  it(`${name} forwards input identity, results and adapted options for root/joined reads`, async () => {
    const root = delegates();
    const joined = delegates();
    const resolveRoot = vi.fn(() => root);
    const executor: SqlExecutor = { query: vi.fn() };
    const adapt = vi.fn((_transaction: NativeTransaction) => executor);
    const reads = createReads(resolveRoot, joined, adapt);
    const read = select(reads);

    expect(resolveRoot).not.toHaveBeenCalled();
    expect(adapt).not.toHaveBeenCalled();

    for (const options of [undefined, {}]) {
      const result = await read(input, options);
      const spy = selectSpy(root);
      expect(spy).toHaveBeenLastCalledWith(input);
      expect(spy.mock.calls.at(-1)?.[0]).toBe(input);
      expect(result).toBe(await spy.mock.results.at(-1)?.value);
    }

    expect(resolveRoot).toHaveBeenCalledTimes(2);
    expect(adapt).not.toHaveBeenCalled();
    resolveRoot.mockImplementation(() => {
      throw new Error("Joined reads must never resolve root");
    });

    const transaction = { id: "native" };
    const result = await read(input, { transaction });
    const spy = selectSpy(joined);

    expect(adapt).toHaveBeenCalledExactlyOnceWith(transaction);
    expect(spy).toHaveBeenCalledExactlyOnceWith(input, { transaction: executor });
    expect(spy.mock.calls[0]?.[0]).toBe(input);
    expect(result).toBe(await spy.mock.results[0]?.value);
    expect(resolveRoot).toHaveBeenCalledTimes(2);

    const failure = new Error("Delegated failure");
    spy.mockRejectedValueOnce(failure);
    await expect(read(input, { transaction })).rejects.toBe(failure);
  });
}

describe("US007 read forwarding (ADR-0016/0020, EC011)", () => {
  testRead(
    "resources.get",
    (r) => r.resources.get.bind(r.resources),
    getInput,
    (r) => r.resources.get,
  );
  testRead(
    "resources.list",
    (r) => r.resources.list.bind(r.resources),
    { ...listInput, kind: "person" },
    (r) => r.resources.list,
  );
  testRead(
    "schedules.get",
    (r) => r.schedules.get.bind(r.schedules),
    getInput,
    (r) => r.schedules.get,
  );
  testRead(
    "schedules.list",
    (r) => r.schedules.list.bind(r.schedules),
    { ...listInput, resourceId: "host", shared: false },
    (r) => r.schedules.list,
  );
  testRead(
    "bookingTypes.get",
    (r) => r.bookingTypes.get.bind(r.bookingTypes),
    getInput,
    (r) => r.bookingTypes.get,
  );
  testRead(
    "bookingTypes.list",
    (r) => r.bookingTypes.list.bind(r.bookingTypes),
    listInput,
    (r) => r.bookingTypes.list,
  );
  testRead(
    "bookings.get",
    (r) => r.bookings.get.bind(r.bookings),
    getInput,
    (r) => r.bookings.get,
  );
  testRead(
    "bookings.list",
    (r) => r.bookings.list.bind(r.bookings),
    {
      ...listInput,
      resourceId: "host",
      bookingTypeId: "visit",
      status: "confirmed" as const,
      range: { startsAt: "2026-11-01T05:30:00.123Z", endsAt: "2026-11-01T06:30:00.456Z" },
    },
    (r) => r.bookings.list,
  );
  testRead(
    "bookings.findBlocking",
    (r) => r.bookings.findBlocking.bind(r.bookings),
    {
      tenantId: "tenant",
      resourceIds: ["host"],
      range: { startMs: 1, endMs: 2 },
    },
    (r) => r.bookings.findBlocking,
  );
  testRead(
    "events.list",
    (r) => r.events.list.bind(r.events),
    { tenantId: "tenant", bookingId: "booking" },
    (r) => r.events.list,
  );
  testRead(
    "idempotency.find",
    (r) => r.idempotency.find.bind(r.idempotency),
    { tenantId: "tenant", scope: "create", key: "key" },
    (r) => r.idempotency.find,
  );
});
