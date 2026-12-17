import { afterEach, describe, expect, it } from "vite-plus/test";
import { windows } from "../src/index.ts";
import { createTestLimits, type TestLimits } from "../src/testing.ts";

const day = 86_400_000;
let cap = 10;
let open: TestLimits<"pages">[] = [];

async function setup() {
  cap = 10;
  const test = await createTestLimits({
    allowances: () => [{ source: "plan", limits: { pages: cap } }],
    meters: { pages: { window: windows.calendarMonth("UTC") } },
  });
  open.push(test);
  return { ...test, pages: test.limits.forTenant("acme").meter("pages") };
}

afterEach(async () => {
  await Promise.all(open.map((test) => test.close()));
  open = [];
});

describe("meter on the reference ledger", () => {
  // PostgreSQL and PGlite store timestamptz only up to 9999-12-31T23:59:59.999Z through the
  // drivers' ISO strings; a later expiry failed inside the store with a raw driver error.
  it.each([
    ["the end of year 9999 plus 1 ms", Date.parse("9999-12-31T23:59:59.999Z") + 1],
    ["year 10000", Date.parse("+010000-01-01T00:00:00.000Z")],
    ["the last valid Date", 8.64e15],
    ["past the last valid Date", Number.MAX_SAFE_INTEGER],
  ])("refuses a holdMs whose expiry is %s with INVALID_INPUT", async (_, expiry) => {
    const { pages, clock } = await setup();
    await expect(
      pages.reserve({ key: "forever", quantity: 1, holdMs: expiry - clock.now().getTime() }),
    ).rejects.toMatchObject({
      name: "LimitsError",
      code: "INVALID_INPUT",
      details: { path: "holdMs", reason: "expiry_out_of_range" },
    });
    await expect(pages.availability()).resolves.toMatchObject({ used: 0, left: 10 });
  });

  // A lifetime window from the earliest Date, or a clock past year 9999, reached the driver as a
  // timestamp PostgreSQL cannot parse and failed with a raw 22009 error.
  it.each([
    ["starts before year 1", new Date(-8.64e15), new Date(8.64e15)],
    ["ends after year 9999", new Date(0), new Date(Date.parse("+010000-01-01T00:00:00.001Z"))],
  ])("refuses a window that %s with INVALID_INPUT", async (_, start, end) => {
    const test = await createTestLimits({
      allowances: [{ source: "plan", limits: { pages: 10 } }],
      meters: { pages: { window: () => ({ start, end }) } },
    });
    open.push(test);
    const pages = test.limits.forTenant("acme").meter("pages");
    const refusal = {
      name: "LimitsError",
      code: "INVALID_INPUT",
      details: { path: "window", reason: "period_out_of_range" },
    };
    await expect(pages.reserve({ key: "a", quantity: 1, holdMs: 1_000 })).rejects.toMatchObject(
      refusal,
    );
    await expect(pages.availability()).rejects.toMatchObject(refusal);
  });

  it("accepts a lifetime window from year 1 to the end of year 9999", async () => {
    const test = await createTestLimits({
      allowances: [{ source: "plan", limits: { pages: 10 } }],
      meters: {
        pages: {
          window: () => ({
            start: new Date("0001-01-01T00:00:00.000Z"),
            end: new Date("+010000-01-01T00:00:00.000Z"),
          }),
        },
      },
    });
    open.push(test);
    const pages = test.limits.forTenant("acme").meter("pages");
    await expect(pages.reserve({ key: "a", quantity: 1, holdMs: 1_000 })).resolves.toMatchObject({
      status: "held",
    });
  });

  it("refuses a clock past year 9999 with INVALID_INPUT on the clock, not holdMs", async () => {
    const { pages, clock } = await setup();
    clock.set("+010000-01-02T00:00:00.000Z");
    const refusal = {
      name: "LimitsError",
      code: "INVALID_INPUT",
      details: { path: "clock", reason: "out_of_range" },
    };
    await expect(pages.reserve({ key: "a", quantity: 1, holdMs: 1_000 })).rejects.toMatchObject(
      refusal,
    );
    await expect(pages.record({ key: "b", quantity: 1 })).rejects.toMatchObject(refusal);
    await expect(pages.availability()).rejects.toMatchObject(refusal);
  });

  it("holds until the last storable instant, 9999-12-31T23:59:59.999Z", async () => {
    const { pages, clock } = await setup();
    const last = Date.parse("9999-12-31T23:59:59.999Z");
    await expect(
      pages.reserve({ key: "long", quantity: 1, holdMs: last - clock.now().getTime() }),
    ).resolves.toEqual({ status: "held", key: "long" });
    await expect(pages.availability()).resolves.toMatchObject({ used: 1, left: 9 });
  });

  it("holds, deduplicates and refuses with LIMIT_REACHED and KEY_CONFLICT", async () => {
    const { pages } = await setup();
    await expect(pages.reserve({ key: "a", quantity: 6, holdMs: day })).resolves.toEqual({
      status: "held",
      key: "a",
    });
    await expect(pages.reserve({ key: "a", quantity: 6, holdMs: day })).resolves.toEqual({
      status: "duplicate",
      key: "a",
      state: "held",
    });
    await expect(pages.reserve({ key: "a", quantity: 5, holdMs: day })).rejects.toMatchObject({
      name: "LimitsError",
      code: "KEY_CONFLICT",
    });
    await expect(pages.record({ key: "a", quantity: 6 })).rejects.toMatchObject({
      code: "KEY_CONFLICT",
    });
    await expect(pages.reserve({ key: "b", quantity: 5, holdMs: day })).rejects.toMatchObject({
      code: "LIMIT_REACHED",
      details: { scope: "tenant", cap: 10, left: 4 },
    });
    await expect(pages.availability()).resolves.toEqual({
      scope: "tenant",
      cap: 10,
      source: "plan",
      used: 6,
      left: 4,
      windowStart: "2026-01-01T00:00:00.000Z",
      resetsAt: "2026-02-01T00:00:00.000Z",
    });
  });

  it("enforces the allowance the service displays, so a lowered cap refuses at once", async () => {
    const { limits, pages } = await setup();
    await pages.record({ key: "first", quantity: 4 });
    cap = 4;
    await expect(limits.forTenant("acme").allowance("pages")).resolves.toEqual({
      cap: 4,
      source: "plan",
    });
    await expect(pages.record({ key: "second", quantity: 1 })).rejects.toMatchObject({
      code: "LIMIT_REACHED",
    });
  });

  it("records a charge as settled and replays it as a settled duplicate", async () => {
    const { pages } = await setup();
    await expect(pages.record({ key: "c", quantity: 2 })).resolves.toEqual({
      status: "settled",
      key: "c",
    });
    await expect(pages.record({ key: "c", quantity: 2 })).resolves.toEqual({
      status: "duplicate",
      key: "c",
      state: "settled",
    });
    await expect(pages.settle({ key: "c", quantity: 2 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("settles once, then reports already_settled, and refuses another quantity", async () => {
    const { pages } = await setup();
    await pages.reserve({ key: "job", quantity: 5, holdMs: day });
    await expect(pages.settle({ key: "job", quantity: 7 })).resolves.toEqual({ status: "settled" });
    await expect(pages.settle({ key: "job", quantity: 7 })).resolves.toEqual({
      status: "already_settled",
      late: false,
    });
    await expect(pages.settle({ key: "job", quantity: 3 })).rejects.toMatchObject({
      code: "KEY_CONFLICT",
    });
    await expect(pages.release({ key: "job" })).resolves.toEqual({ status: "already_settled" });
    expect((await pages.availability()).used).toBe(7);
  });

  it("reports already_released when settling a released reservation, not released", async () => {
    const { pages } = await setup();
    await pages.reserve({ key: "job", quantity: 5, holdMs: day });
    await expect(pages.release({ key: "job" })).resolves.toEqual({ status: "released" });
    await expect(pages.release({ key: "job" })).resolves.toEqual({ status: "already_released" });
    await expect(pages.settle({ key: "job", quantity: 1 })).resolves.toEqual({
      status: "already_released",
    });
    await expect(pages.reserve({ key: "job", quantity: 5, holdMs: day })).resolves.toEqual({
      status: "duplicate",
      key: "job",
      state: "released",
    });
    expect((await pages.availability()).used).toBe(0);
    await expect(pages.release({ key: "unknown" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("records usage settled after the hold expired as late instead of dropping it", async () => {
    const { pages, clock, executor } = await setup();
    await pages.reserve({ key: "slow", quantity: 3, holdMs: 1_000 });
    clock.advance(1_000);
    await expect(pages.reserve({ key: "slow", quantity: 3, holdMs: 1_000 })).resolves.toMatchObject(
      {
        state: "expired",
      },
    );
    expect((await pages.availability()).used).toBe(0);

    await expect(pages.settle({ key: "slow", quantity: 4 })).resolves.toEqual({
      status: "expired",
      recorded: true,
    });
    expect((await pages.availability()).used).toBe(4);
    await expect(pages.settle({ key: "slow", quantity: 4 })).resolves.toEqual({
      status: "already_settled",
      late: true,
    });
    const { rows } = await executor.query<{ state: string; actual: number; late: boolean }>(
      "SELECT state, actual, late FROM limits.reservation WHERE request_key = 'slow'",
      [],
    );
    expect(rows).toEqual([{ state: "settled", actual: 4, late: true }]);
  });

  it("settles into the reservation's window after the period rolls over", async () => {
    const { pages, clock } = await setup();
    clock.set("2026-01-31T23:59:00Z");
    await pages.reserve({ key: "overnight", quantity: 2, holdMs: day });
    clock.set("2026-02-01T00:01:00Z");
    expect((await pages.availability()).used).toBe(0);
    await pages.settle({ key: "overnight", quantity: 9 });
    expect((await pages.availability()).used).toBe(0);
    clock.set("2026-01-31T23:59:30Z");
    expect((await pages.availability()).used).toBe(9);
  });

  it("joins a host transaction and rolls back with it", async () => {
    const { limits, pages, executor } = await setup();
    await expect(
      executor.transaction(async (tx) => {
        const joined = limits.inTransaction(tx).forTenant("acme").meter("pages");
        await joined.reserve({ key: "rolled-back", quantity: 10, holdMs: day });
        throw new Error("enqueue failed");
      }),
    ).rejects.toThrow("enqueue failed");
    expect((await pages.availability()).used).toBe(0);
    await expect(pages.settle({ key: "rolled-back", quantity: 1 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses mutations from wrappers that drop the shared session identity", async () => {
    const { limits, executor, pages } = await setup();
    await executor.transaction(async (tx) => {
      const joined = limits.inTransaction({ query: tx.query.bind(tx) }).forTenant("acme");
      await expect(
        joined.meter("pages").record({ key: "lost", quantity: 1 }),
      ).rejects.toMatchObject({ code: "UNIDENTIFIED_SESSION" });
    });
    expect((await pages.availability()).used).toBe(0);
  });

  it("serializes two operations that share one joined transaction", async () => {
    const { limits, executor } = await setup();
    const results = await executor.transaction((tx) => {
      const joined = limits.inTransaction(tx).forTenant("acme").meter("pages");
      return Promise.allSettled([
        joined.reserve({ key: "a", quantity: 8, holdMs: day }),
        joined.reserve({ key: "b", quantity: 8, holdMs: day }),
      ]);
    });
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("throws UNSUPPORTED_ISOLATION for a reservation in a REPEATABLE READ transaction", async () => {
    const { limits, executor } = await setup();
    await expect(
      executor.transaction(async (tx) => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
        await limits
          .inTransaction(tx)
          .forTenant("acme")
          .meter("pages")
          .reserve({ key: "rr", quantity: 1, holdMs: day });
      }),
    ).rejects.toMatchObject({
      name: "LimitsError",
      code: "UNSUPPORTED_ISOLATION",
      details: { isolation: "repeatable read" },
    });
  });

  it("validates keys, quantities and holds before touching the ledger", async () => {
    const { pages } = await setup();
    for (const key of ["", "bad\0key", "\uD800", "x".repeat(256)]) {
      await expect(pages.record({ key, quantity: 1 })).rejects.toMatchObject({
        code: "INVALID_INPUT",
        details: { path: "key" },
      });
    }
    await expect(pages.record({ key: "k", quantity: 2 ** 31 })).rejects.toMatchObject({
      details: { path: "quantity", reason: "exceeds_ledger_range" },
    });
    await expect(pages.reserve({ key: "k", quantity: 1, holdMs: 0 })).rejects.toMatchObject({
      details: { path: "holdMs" },
    });
  });
});
