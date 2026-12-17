import { afterEach, describe, expect, it } from "vite-plus/test";
import { createUsageMeter, isUsageMeteringError, toJsonSafe } from "../src/index.ts";
import { postgresUsageStore } from "../src/postgres.ts";
import { createTestUsageMeter, type TestUsageMeter } from "../src/testing.ts";

let open: TestUsageMeter[] = [];

async function setup() {
  const test = await createTestUsageMeter();
  open.push(test);
  return { ...test, usage: test.meter.forTenant("acme") };
}

afterEach(async () => {
  await Promise.all(open.map((test) => test.close()));
  open = [];
});

const occurredAt = "2026-11-30T18:30:00.000Z";

describe("usage meter", () => {
  it("requires a callback executor and keeps pending reads on that transaction", async () => {
    const { executor, meter, usage } = await setup();
    const root = { query: executor.query.bind(executor) };
    expect(() => postgresUsageStore(root).inTransaction(root)).toThrowError(
      expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
    );
    await executor.transaction(async (tx) => {
      expect(() => meter.inTransaction(executor)).toThrowError(
        expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
      );
      const joined = meter.inTransaction(tx).forTenant(usage.tenantId);
      await joined.record({ meter: "api", key: "one", quantity: 7n, occurredAt });
      expect(
        await joined.total({ meter: "api", from: occurredAt, to: "2026-12-01T00:00:00Z" }),
      ).toEqual({ quantity: 7n, events: 1n });
    });
  });

  it("only untimed originals require a working clock", async () => {
    const { store } = await setup();
    const usage = createUsageMeter({ store, clock: { now: () => new Date(NaN) } }).forTenant("a");
    const event = { meter: "api", key: "base", quantity: 3n };
    expect(await usage.record({ ...event, occurredAt })).toEqual({ status: "recorded" });
    expect(
      await usage.record({ ...event, key: "adjust", quantity: -1n, adjustmentOf: "base" }),
    ).toEqual({ status: "recorded" });
    await expect(usage.record({ ...event, key: "untimed" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { path: "clock" },
    });
  });

  it("returns typed errors for missing events and windows", async () => {
    const { usage } = await setup();
    for (const method of ["record", "total", "totals"] as const) {
      await expect(usage[method](null as never)).rejects.toMatchObject({
        code: "INVALID_INPUT",
        details: { reason: "not_object" },
      });
    }
  });

  it("returns occurred_at_mismatch, not original_missing, for a correction with the wrong date", async () => {
    const { usage } = await setup();
    await usage.record({ meter: "api", key: "job/1", quantity: 7n, occurredAt });
    await expect(
      usage.record({
        meter: "api",
        key: "fix/1",
        adjustmentOf: "job/1",
        quantity: -2n,
        occurredAt: "2026-12-01T00:00:00.000Z",
      }),
    ).resolves.toEqual({ status: "occurred_at_mismatch" });
    await expect(
      usage.record({
        meter: "api",
        key: "fix/2",
        adjustmentOf: "job/404",
        quantity: -2n,
        occurredAt,
      }),
    ).resolves.toEqual({ status: "original_missing" });
  });

  it("records a correction at its original's time when occurredAt is omitted", async () => {
    const { usage } = await setup();
    await usage.record({ meter: "api", key: "job/1", quantity: 7n, occurredAt });
    const correction = { meter: "api", key: "fix/1", adjustmentOf: "job/1", quantity: -2n };
    await expect(usage.record(correction)).resolves.toEqual({ status: "recorded" });
    await expect(usage.record(correction)).resolves.toEqual({ status: "duplicate" });
    await expect(usage.record({ ...correction, occurredAt })).resolves.toEqual({
      status: "duplicate",
    });
    await expect(
      usage.total({ meter: "api", from: "2026-11-30T00:00:00Z", to: "2026-12-01T00:00:00Z" }),
    ).resolves.toEqual({ quantity: 5n, events: 2n });
  });

  it("stamps an omitted occurredAt with the clock, and a retry stays a duplicate after it moves", async () => {
    const { usage, clock, executor } = await setup();
    clock.set("2026-03-04T05:06:07.008Z");
    await expect(usage.record({ meter: "api", key: "now", quantity: 1n })).resolves.toEqual({
      status: "recorded",
    });
    clock.advance(60_000);
    await expect(usage.record({ meter: "api", key: "now", quantity: 1n })).resolves.toEqual({
      status: "duplicate",
    });
    const { rows } = await executor.query<{ at: string }>(
      "SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS') AS at FROM usage_metering.event",
      [],
    );
    expect(rows).toEqual([{ at: "2026-03-04T05:06:07.008" }]);
  });

  it("throws KEY_CONFLICT when a key is replayed with a different event", async () => {
    const { usage } = await setup();
    await usage.record({ meter: "api", key: "job/1", quantity: 7n, occurredAt });
    const conflict = await usage
      .record({ meter: "api", key: "job/1", quantity: 8n, occurredAt })
      .catch((error: unknown) => error);
    expect(isUsageMeteringError(conflict, "KEY_CONFLICT")).toBe(true);
  });

  it("sums per UTC day with zero-filled days and partial edges", async () => {
    const { usage } = await setup();
    for (const [key, at, quantity] of [
      ["a", "2026-11-01T00:00:00.000Z", 1n],
      ["b", "2026-11-01T23:59:59.999Z", 2n],
      ["c", "2026-11-03T12:00:00.000Z", 4n],
      ["d", "2026-11-04T00:00:00.000Z", 8n],
    ] as const) {
      await usage.record({ meter: "api", key, quantity, occurredAt: at });
    }
    const days = await usage.totals({
      meter: "api",
      from: "2026-11-01T12:00:00Z",
      to: "2026-11-04T00:00:00Z",
      groupBy: "day",
    });
    expect(days).toEqual([
      { day: "2026-11-01T00:00:00.000Z", quantity: 2n, events: 1n },
      { day: "2026-11-02T00:00:00.000Z", quantity: 0n, events: 0n },
      { day: "2026-11-03T00:00:00.000Z", quantity: 4n, events: 1n },
    ]);
    expect(days.map(toJsonSafe)).toEqual([
      { day: "2026-11-01T00:00:00.000Z", quantity: "2", events: "1" },
      { day: "2026-11-02T00:00:00.000Z", quantity: "0", events: "0" },
      { day: "2026-11-03T00:00:00.000Z", quantity: "4", events: "1" },
    ]);
    expect(
      JSON.parse(JSON.stringify(toJsonSafe({ quantity: 2n ** 63n - 1n, events: 1n }))),
    ).toEqual({ quantity: "9223372036854775807", events: "1" });
  });

  it("keeps tenants apart and joins a host transaction", async () => {
    const { meter, usage, executor } = await setup();
    await expect(
      executor.transaction(async (tx) => {
        await meter.inTransaction(tx).forTenant("acme").record({
          meter: "api",
          key: "rolled-back",
          quantity: 3n,
          occurredAt,
        });
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    await usage.record({ meter: "api", key: "kept", quantity: 3n, occurredAt });
    const window = { meter: "api", from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" };
    await expect(usage.total(window)).resolves.toEqual({ quantity: 3n, events: 1n });
    await expect(meter.forTenant("other").total(window)).resolves.toEqual({
      quantity: 0n,
      events: 0n,
    });
  });

  it("accepts only ISO 8601 instants with an offset, whatever the host time zone", async () => {
    const { usage } = await setup();
    const original = process.env.TZ;
    try {
      for (const zone of ["America/Los_Angeles", "Asia/Kolkata"]) {
        process.env.TZ = zone;
        for (const [instant, reason] of [
          ["1", "invalid_instant"],
          ["March 7, 2026", "invalid_instant"],
          ["2026-11-01", "invalid_instant"],
          ["2026-11-01T00:00:00", "missing_offset"],
          ["2026-11-01T00:00:00.0001Z", "sub_millisecond"],
          ["9999-12-31T23:59:59-23:59", "out_of_range"],
        ] as const) {
          await expect(
            usage.record({ meter: "api", key: `bad/${zone}`, quantity: 1n, occurredAt: instant }),
            `${zone} ${instant}`,
          ).rejects.toMatchObject({
            code: "INVALID_INPUT",
            details: { path: "occurredAt", reason },
          });
          await expect(
            usage.total({ meter: "api", from: instant, to: "2027-01-01T00:00Z" }),
          ).rejects.toMatchObject({ details: { path: "from", reason } });
        }
        await usage.record({
          meter: "api",
          key: `ok/${zone}`,
          quantity: 1n,
          occurredAt: "2026-11-01t05:30+05:30",
        });
      }
      // Both events are stored at 2026-11-01T00:00Z, whichever zone the host was in.
      await expect(
        usage.total({
          meter: "api",
          from: "2026-10-31T17:00:00-07:00",
          to: "2026-11-01T00:00:00.001Z",
        }),
      ).resolves.toEqual({ quantity: 2n, events: 2n });
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("rejects invalid events and windows with INVALID_INPUT before I/O", async () => {
    const { usage, meter } = await setup();
    const invalid = (path: string, reason?: string) => ({
      name: "UsageMeteringError",
      code: "INVALID_INPUT",
      details: reason ? { path, reason } : expect.objectContaining({ path }),
    });
    await expect(
      usage.record({ meter: "api", key: "bad", quantity: -1n, occurredAt }),
    ).rejects.toMatchObject(invalid("quantity", "negative"));
    await expect(
      usage.record({ meter: "api", key: "bad", quantity: 0n, occurredAt }),
    ).rejects.toMatchObject(invalid("quantity", "zero"));
    await expect(
      usage.record({ meter: "api", key: "self", adjustmentOf: "self", quantity: -1n }),
    ).rejects.toMatchObject(invalid("adjustmentOf", "adjusts_itself"));
    await expect(
      usage.record({ meter: "api", key: "bad", quantity: 1n, occurredAt: "tomorrow" }),
    ).rejects.toMatchObject(invalid("occurredAt", "invalid_instant"));
    await expect(
      usage.total({ meter: "api", from: occurredAt, to: occurredAt }),
    ).rejects.toMatchObject(invalid("to", "not_after_from"));
    await expect(
      usage.totals({
        meter: "api",
        from: "2020-01-01T00:00Z",
        to: "2026-01-01T00:00Z",
        groupBy: "day",
      }),
    ).rejects.toMatchObject(invalid("to", "too_many_days"));
    expect(() => meter.forTenant("bad\u0000tenant")).toThrow(
      expect.objectContaining(invalid("tenantId", "control_character")),
    );
  });
});
