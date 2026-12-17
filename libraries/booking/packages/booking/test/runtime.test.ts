import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { BookingError } from "@makerkit/booking-core";
import { createBooking } from "../src/create-booking.ts";
import type { BookingConfig } from "../src/create-booking.ts";
import { createOperationContext, createServiceContext } from "../src/internal/context.ts";
import { generateDefaultId, generateId } from "../src/internal/ids.ts";
import type { IdPrefix } from "../src/internal/ids.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

const now = "2026-11-16T12:34:56.789Z";
const prefixes: IdPrefix[] = ["res", "sch", "btyp", "bk", "evt"];

function configure(overrides: Record<string, unknown>): BookingConfig {
  return { adapter: fakeAdapter, ...overrides } as BookingConfig;
}

function expectValidation(fn: () => unknown, reason: string): void {
  expect(fn).toThrow(BookingError);
  expect(fn).toThrow(
    expect.objectContaining({
      code: "VALIDATION_FAILED",
      details: expect.objectContaining({ reason, value: expect.any(String) }),
    }),
  );
}

afterEach(() => vi.restoreAllMocks());

describe("US001 lazy configuration", () => {
  it("constructs and re-scopes without clock, randomness, ID generator or adapter calls", () => {
    const fail = vi.fn(() => {
      throw new Error("unexpected call");
    });
    const adapter = {
      ...fakeAdapter,
      read: new Proxy(fakeAdapter.read, { get: fail }),
      checkSchema: fail,
      execute: fail,
      transaction: fail,
    };
    const random = vi.spyOn(crypto, "getRandomValues");
    const client = createBooking({ adapter, clock: { now: fail }, generateId: fail }).forTenant(
      "default",
    );
    expect(client.tenantId).toBe("default");
    expect(client.forTenant("other").forTenant("third").tenantId).toBe("third");
    expect(client.tenantId).toBe("default");
    expect(fail).not.toHaveBeenCalled();
    expect(random).not.toHaveBeenCalled();
    expect(createServiceContext({ adapter: fakeAdapter }).maxRangeDays).toBe(62);
    expect(
      createServiceContext({ adapter: fakeAdapter, limits: { maxRangeDays: 7 } }).maxRangeDays,
    ).toBe(7);
  });

  it.each([null, undefined, [], 1])("rejects malformed config %s", (value) => {
    expectValidation(
      () => createBooking(value as unknown as BookingConfig).forTenant("default"),
      "invalid_config",
    );
  });

  it.each([null, undefined, [], "adapter"])("rejects malformed adapter %s", (adapter) => {
    expectValidation(
      () => createBooking(configure({ adapter })).forTenant("default"),
      "invalid_adapter",
    );
  });

  it("rejects a different contract major", () => {
    expect(() =>
      createBooking(configure({ adapter: { ...fakeAdapter, contractVersion: 2 } })).forTenant(
        "default",
      ),
    ).toThrow(expect.objectContaining({ code: "ADAPTER_ERROR" }));
  });

  it.each(["", null, 2, {}])("rejects invalid tenants %s in both entry points", (tenant) => {
    const service = createBooking({ adapter: fakeAdapter });
    expectValidation(() => service.forTenant(tenant as string), "empty_tenant_id");
    expectValidation(
      () => service.forTenant("tenant").forTenant(tenant as string),
      "empty_tenant_id",
    );
  });

  it("has no implicit default tenant: the service only offers forTenant", () => {
    const service = createBooking({ adapter: fakeAdapter });
    expect(Object.keys(service)).toEqual(["forTenant"]);
    // @ts-expect-error tenant-scoped namespaces exist only on forTenant's client
    expect(service.resources).toBeUndefined();
    // @ts-expect-error defaultTenantId was removed; the tenant comes from server context
    createBooking({ adapter: fakeAdapter, defaultTenantId: "default" });
  });

  it("preserves tenant identity without trimming", () => {
    expect(createBooking({ adapter: fakeAdapter }).forTenant(" tenant ").tenantId).toBe(" tenant ");
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "62", null])(
    "rejects invalid limits %s",
    (maxRangeDays) => {
      expectValidation(
        () => createBooking(configure({ limits: { maxRangeDays } })).forTenant("default"),
        "invalid_max_range_days",
      );
    },
  );

  it.each([null, [], 4])("rejects malformed limits %s", (limits) => {
    expectValidation(
      () => createBooking(configure({ limits })).forTenant("default"),
      "invalid_limits",
    );
  });

  it.each([null, "clock", 1, {}])("rejects malformed callbacks %s", (value) => {
    expectValidation(
      () => createBooking(configure({ clock: value })).forTenant("default"),
      "invalid_clock",
    );
    expectValidation(
      () => createBooking(configure({ generateId: value })).forTenant("default"),
      "invalid_generated_id",
    );
  });

  it("rejects a bare clock function: the clock is a Clock object with now()", () => {
    expect(() => createBooking(configure({ clock: () => new Date() }))).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ reason: "invalid_clock" }) }),
    );
  });

  it.each([
    null,
    [],
    { booking: null },
    { booking: {} },
    { booking: { "~standard": { version: 2, vendor: "test", validate: () => ({ value: {} }) } } },
    { booking: { "~standard": { version: 1, vendor: 1, validate: () => ({ value: {} }) } } },
    { booking: { "~standard": { version: 1, vendor: "test", validate: null } } },
  ])("rejects malformed metadata schema configuration", (metadata) => {
    expectValidation(
      () => createBooking(configure({ metadata })).forTenant("default"),
      "invalid_metadata_schema",
    );
  });

  it("does not invoke metadata validators at construction", () => {
    const validate = vi.fn(() => ({ value: {} }));
    createBooking({
      adapter: fakeAdapter,
      metadata: {
        booking: { "~standard": { version: 1, vendor: "test", validate } },
      },
    }).forTenant("default");
    createBooking({ adapter: fakeAdapter, metadata: {} }).forTenant("default");
    createBooking({ adapter: fakeAdapter, metadata: { booking: undefined } }).forTenant("default");
    expect(validate).not.toHaveBeenCalled();
  });
});

describe("US001 operation clock", () => {
  it("reads once per execution and reuses the instant for all IDs (I5)", () => {
    const date = new Date(now);
    const clock = vi.fn(() => date);
    const context = createServiceContext({ adapter: fakeAdapter, clock: { now: clock } });
    const operation = createOperationContext(context, "tenant");
    date.setUTCFullYear(2030);
    expect(operation).toMatchObject({ tenantId: "tenant", now, nowMs: Date.parse(now) });
    for (const prefix of prefixes) {
      const id = operation.generateId(prefix);
      expect(id).toMatch(
        new RegExp(
          `^${prefix}_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`,
        ),
      );
      const timestamp = id
        .slice(prefix.length + 1)
        .replaceAll("-", "")
        .slice(0, 12);
      expect(parseInt(timestamp, 16)).toBe(Date.parse(now));
    }
    expect(clock).toHaveBeenCalledTimes(1);
    expect(createOperationContext(context, "tenant").now).toBe(date.toISOString());
    expect(clock).toHaveBeenCalledTimes(2);
  });

  it("uses the default clock lazily", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(now));
      expect(
        createOperationContext(createServiceContext({ adapter: fakeAdapter }), "default").now,
      ).toBe(now);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([new Date(NaN), now, null, {}, new Date("+010000-01-01T00:00:00Z")])(
    "sanitizes invalid clock results %s",
    (value) => {
      const context = createServiceContext(configure({ clock: { now: () => value } }));
      expectValidation(() => createOperationContext(context, "tenant"), "invalid_clock");
    },
  );

  it("sanitizes thrown clock exceptions", () => {
    const clock = () => {
      throw new Error("private clock failure");
    };
    expectValidation(
      () =>
        createOperationContext(
          createServiceContext({ adapter: fakeAdapter, clock: { now: clock } }),
          "tenant",
        ),
      "invalid_clock",
    );
  });

  it("validates tenant before reading the clock", () => {
    const clock = vi.fn(() => new Date(now));
    expectValidation(
      () =>
        createOperationContext(
          createServiceContext({ adapter: fakeAdapter, clock: { now: clock } }),
          "",
        ),
      "empty_tenant_id",
    );
    expect(clock).not.toHaveBeenCalled();
  });
});

describe("US001 prefixed IDs (DEC005)", () => {
  it.each(prefixes)("encodes %s UUIDv7 with deterministic randomness", (prefix) => {
    const random = vi.fn((bytes: Uint8Array) => {
      bytes.fill(255);
    });
    expect(generateDefaultId(prefix, 0x0123456789ab, random)).toBe(
      `${prefix}_01234567-89ab-7fff-bfff-ffffffffffff`,
    );
    expect(random).toHaveBeenCalledTimes(1);
  });

  it("retains random payload bits at timestamp boundaries", () => {
    expect(
      generateDefaultId("bk", 0, (bytes) => {
        bytes.fill(0);
      }),
    ).toBe("bk_00000000-0000-7000-8000-000000000000");
    expect(
      generateDefaultId("bk", 0xffffffffffff, (bytes) => {
        bytes.fill(0);
      }),
    ).toBe("bk_ffffffff-ffff-7000-8000-000000000000");
  });

  it.each([-1, 1.5, NaN, Infinity, 0x1000000000000])(
    "rejects unrepresentable timestamps %s",
    (value) => {
      expectValidation(() => generateDefaultId("bk", value), "invalid_clock");
    },
  );

  it("passes exact prefixes to injected generators and allows custom formats", () => {
    const generator = vi.fn((prefix: string) => `custom:${prefix}`);
    const context = createServiceContext({
      adapter: fakeAdapter,
      clock: { now: () => new Date(now) },
      generateId: generator,
    });
    const operation = createOperationContext(context, "tenant");
    for (const prefix of prefixes) {
      expect(operation.generateId(prefix)).toBe(`custom:${prefix}`);
      expect(generator).toHaveBeenCalledWith(prefix);
    }
  });

  it.each(["", null, undefined, 42, {}])("sanitizes invalid generated IDs", (value) => {
    const generator = (() => value) as (prefix: string) => string;
    expectValidation(() => generateId("bk", Date.parse(now), generator), "invalid_generated_id");
  });

  it("sanitizes generator exceptions", () => {
    const generator = () => {
      throw new Error("private generator failure");
    };
    expectValidation(() => generateId("evt", Date.parse(now), generator), "invalid_generated_id");
  });
});
