import { describe, expect, it } from "vite-plus/test";
import {
  admitUsage,
  applySettlement,
  createLimits,
  isLimitsError,
  LimitsError,
  recordUsage,
  resolveAllowance,
  tightestCapacity,
  windows,
} from "../src/index.ts";

const unexpectedWrite = async (): Promise<never> => {
  throw new Error("Unexpected write");
};

describe("policy", () => {
  it("editing a displayed fallback cannot change another tenant's policy", async () => {
    const first = createLimits({});
    const other = createLimits({}).forTenant("other");
    const displayed = await first.forTenant("one").allowance("pages");
    displayed.cap = null;
    displayed.source = "edited";
    expect(await other.allowance("storage")).toEqual({ cap: 0, source: "unset" });

    const fallback = { cap: 3, source: "trial" };
    const quote = resolveAllowance("pages", [], fallback);
    quote.cap = 100;
    expect(resolveAllowance("pages", [], fallback)).toEqual({ cap: 3, source: "trial" });
  });

  it("gives an explicit unlimited plan allowance precedence over defaults", async () => {
    const limits = createLimits({
      allowances: [
        { source: "plan", limits: { pages: null } },
        { source: "default", limits: { pages: 20 } },
      ],
    });
    const tenant = limits.forTenant("acme");
    await expect(tenant.allowance("pages")).resolves.toEqual({ cap: null, source: "plan" });
  });

  it("reads tenant-specific sources and fails closed for an allowance no source sets", async () => {
    const seen: unknown[] = [];
    const limits = createLimits({
      allowances: (context) => {
        seen.push(context);
        return context.tenantId === "pro" ? [{ source: "pro plan", limits: { seats: 10 } }] : [];
      },
    });
    await expect(limits.forTenant("pro").allowance("seats")).resolves.toEqual({
      cap: 10,
      source: "pro plan",
    });
    await expect(limits.forTenant("free").allowance("seats")).resolves.toEqual({
      cap: 0,
      source: "unset",
    });
    expect(seen).toEqual([
      { tenantId: "pro", key: "seats", executor: null },
      { tenantId: "free", key: "seats", executor: null },
    ]);
  });

  it("refuses an unknown meter and a tenant ID that fails the shared ID rule", () => {
    const limits = createLimits({});
    expect(() => limits.forTenant("")).toThrow(LimitsError);
    expect(() => (limits.forTenant("acme").meter as (name: string) => unknown)("pages")).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        details: { path: "meter", reason: "unknown_meter" },
      }),
    );
  });
});

describe("accounting helpers", () => {
  it("throws LIMIT_REACHED in member-first order even when the team has less capacity", async () => {
    const capacities = [
      { scope: "member", cap: 4, used: 3 },
      { scope: "team", cap: 8, used: 8 },
    ];
    expect(tightestCapacity(capacities)?.scope).toBe("team");
    const refusal = await admitUsage({
      quantity: 2,
      read: async () => capacities,
      commit: unexpectedWrite,
    }).catch((error: unknown) => error);
    expect(isLimitsError(refusal, "LIMIT_REACHED")).toBe(true);
    expect((refusal as LimitsError).details).toEqual({ scope: "member", cap: 4, left: 1 });
  });

  it("returns the committed value when every capacity admits the quantity", async () => {
    await expect(
      admitUsage({
        quantity: 1,
        read: async () => [{ scope: "team", cap: null, used: 99 }],
        commit: async () => "written",
      }),
    ).resolves.toBe("written");
  });

  it("settles by the difference and throws NOT_FOUND without a record", async () => {
    const deltas: number[] = [];
    await expect(
      applySettlement({
        quantity: 3,
        read: async () => 5,
        commit: async (d) => void deltas.push(d),
      }),
    ).resolves.toEqual({ status: "settled", delta: -2 });
    expect(deltas).toEqual([-2]);
    await expect(
      applySettlement({ quantity: 3, read: async () => null, commit: unexpectedWrite }),
    ).rejects.toMatchObject({ name: "LimitsError", code: "NOT_FOUND" });
  });

  it("refuses a guarded counter write with LIMIT_REACHED by default", async () => {
    await expect(
      recordUsage({ quantity: 1, cap: 5, commit: async () => undefined }),
    ).rejects.toMatchObject({ code: "LIMIT_REACHED" });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid usage or allowance %s with INVALID_INPUT before accounting writes",
    async (invalid) => {
      const invalidInput = { name: "LimitsError", code: "INVALID_INPUT" };
      for (const capacity of [
        { scope: "team", cap: invalid, used: 0 },
        { scope: "team", cap: 10, used: invalid },
        { scope: "team", cap: null, used: invalid },
      ]) {
        await expect(
          admitUsage({ quantity: 1, read: async () => [capacity], commit: unexpectedWrite }),
        ).rejects.toMatchObject(invalidInput);
      }
      await expect(
        admitUsage({ quantity: invalid, read: unexpectedWrite, commit: unexpectedWrite }),
      ).rejects.toMatchObject(invalidInput);
      await expect(
        recordUsage({ quantity: 1, cap: invalid, commit: unexpectedWrite }),
      ).rejects.toMatchObject(invalidInput);
      await expect(
        applySettlement({ quantity: 1, read: async () => invalid, commit: unexpectedWrite }),
      ).rejects.toMatchObject(invalidInput);
      expect(() =>
        resolveAllowance("jobs", [{ source: "plan", limits: { jobs: invalid } }], {
          source: "fallback",
          cap: null,
        }),
      ).toThrow(expect.objectContaining(invalidInput));
    },
  );
});

describe("meter names", () => {
  it("accepts only declared meter names at compile time", () => {
    const limits = createLimits({
      store: {
        mutate: unexpectedWrite,
        read: unexpectedWrite,
        inTransaction() {
          return this;
        },
      },
      meters: { pages: { window: windows.fixed(1_000) } },
    });
    const tenant = limits.forTenant("acme");
    expect(typeof tenant.meter("pages").reserve).toBe("function");
    // @ts-expect-error "pagse" is not a declared meter.
    expect(() => tenant.meter("pagse")).toThrow(LimitsError);
  });
});
