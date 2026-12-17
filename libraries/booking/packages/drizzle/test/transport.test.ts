import { createRequire } from "node:module";
import { BookingError } from "@makerkit/booking";
import { DrizzleQueryError } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { query } from "../src/internal/query.ts";
import { unwrapQueryError } from "../src/internal/query-errors.ts";
import { normalizeRows } from "../src/internal/results.ts";

function wrap(cause: unknown): DrizzleQueryError {
  return new DrizzleQueryError("PRIVATE SQL", ["PRIVATE PARAMETER"], cause as Error);
}

function expectDriverError(error: unknown) {
  expect(error).toBeInstanceOf(BookingError);
  expect(error).toMatchObject({
    code: "ADAPTER_ERROR",
    details: { reason: "driver_error", value: "database" },
  });
  expect(error).not.toHaveProperty("cause");
  expect(JSON.stringify(error)).not.toContain("PRIVATE");
}

describe("normalizeRows (EC006)", () => {
  it.each([[], [{ id: 1 }], [null, "domain decoding is delegated"]])(
    "preserves row contents %j",
    (...rows) => {
      expect(normalizeRows(rows).rows).toBe(rows);
      expect(normalizeRows({ rows, command: "SELECT", rowCount: rows.length })).toEqual({ rows });
    },
  );

  it("accepts postgres.js metadata-bearing arrays and discards metadata", () => {
    const rows = Object.assign([{ id: 1 }], { count: 1, command: "SELECT" });
    const result = normalizeRows(rows);

    expect(result.rows).toBe(rows);
    expect(Object.keys(result)).toEqual(["rows"]);
  });

  it.each([null, undefined, 1, "PRIVATE", {}, { rows: null }, { rows: {} }, () => []])(
    "rejects unsupported result envelopes: %j",
    (result) => {
      expect(() => normalizeRows(result)).toThrowError(
        expect.objectContaining({
          code: "ADAPTER_ERROR",
          details: { reason: "drizzle_result_invalid", value: "rows" },
        }),
      );
    },
  );

  it("sanitizes hostile envelope getters and revoked proxies", () => {
    const hostile = {
      get rows() {
        throw new Error("PRIVATE");
      },
    };
    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();

    for (const result of [hostile, proxy]) {
      expect(() => normalizeRows(result)).toThrowError(
        expect.objectContaining({
          details: { reason: "drizzle_result_invalid", value: "rows" },
        }),
      );
    }
  });
});

describe("unwrapQueryError (EC007)", () => {
  it.each(["23P01", "40P01", "40001"])(
    "DZ1 preserves %s diagnostics from a CJS Drizzle query wrapper",
    async (code) => {
      const require = createRequire(import.meta.url);
      const cjs = require("drizzle-orm") as typeof import("drizzle-orm");
      const driver = Object.assign(new Error("PRIVATE"), {
        code,
        constraint: "allocations_no_overlap",
      });
      const wrapper = new cjs.DrizzleQueryError("PRIVATE SQL", ["PRIVATE"], driver);

      expect(wrapper).not.toBeInstanceOf(DrizzleQueryError);
      await expect(
        query(
          {
            execute: async () => {
              throw wrapper;
            },
          },
          "SELECT 1",
          [],
        ),
      ).rejects.toBe(driver);
    },
  );

  it("DZ1 leaves incomplete structural wrappers and SQLSTATE errors intact", () => {
    const fields = { name: "DrizzleQueryError", query: "PRIVATE", params: [], cause: {} };
    const candidates = [
      { ...fields, name: "Error" },
      { ...fields, query: 1 },
      { ...fields, params: {} },
      { ...fields, code: "40001" },
      Object.create(fields) as unknown,
    ];

    for (const key of ["query", "params", "cause"] as const) {
      const incomplete: Partial<typeof fields> = { ...fields };
      delete incomplete[key];
      candidates.push(incomplete);
    }

    for (const error of candidates) expect(unwrapQueryError(error)).toBe(error);
  });

  it.each(["23P01", "40P01", "40001"])("preserves private %s diagnostics", (code) => {
    const driver = Object.assign(new Error("PRIVATE"), {
      code,
      constraint: "allocations_no_overlap",
      constraint_name: "alternate",
    });

    expect(unwrapQueryError(wrap(wrap(driver)))).toBe(driver);
    expect(unwrapQueryError(driver)).toBe(driver);
  });

  it("preserves BookingErrors and never traverses arbitrary causes", () => {
    const booking = new BookingError("ADAPTER_ERROR", "safe");
    const other = {
      get cause() {
        throw new Error("must not read");
      },
    };

    expect(unwrapQueryError(booking)).toBe(booking);
    expect(unwrapQueryError(wrap(booking))).toBe(booking);
    expect(unwrapQueryError(other)).toBe(other);
    expect(unwrapQueryError(null)).toBeNull();
    expect(unwrapQueryError("failure")).toBe("failure");
  });

  it("accepts eight wrappers and rejects a ninth", () => {
    const driver = { code: "40001" };
    let error: unknown = driver;

    for (let depth = 0; depth < 8; depth += 1) error = wrap(error);

    expect(unwrapQueryError(error)).toBe(driver);
    expectDriverError(unwrapQueryError(wrap(error)));
  });

  it("terminates on cycles, hostile causes and hostile prototype traps", () => {
    const cyclic = wrap(new Error("PRIVATE"));
    cyclic.cause = cyclic;
    const hostile = wrap(new Error("PRIVATE"));
    Object.defineProperty(hostile, "cause", {
      get() {
        throw new Error("PRIVATE");
      },
    });
    const proxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("PRIVATE");
        },
      },
    );

    for (const error of [cyclic, hostile, proxy]) expectDriverError(unwrapQueryError(error));
  });
});

describe("query", () => {
  it("binds compiled SQL and normalizes execution results", async () => {
    const execute = vi.fn(async (_query: SQL) => ({ rows: [{ id: 1 }], rowCount: 1 }));

    expect(await query<{ id: number }>({ execute }, "SELECT $1", [42])).toEqual({
      rows: [{ id: 1 }],
    });
    expect(new PgDialect().sqlToQuery(execute.mock.calls[0]![0]!)).toMatchObject({
      sql: "SELECT $1",
      params: [42],
    });
  });

  it("rejects invalid bindings before executing", async () => {
    const execute = vi.fn();

    await expect(query({ execute }, "SELECT $0", ["PRIVATE"])).rejects.toMatchObject({
      details: { reason: "sql_binding_invalid", value: "query" },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("passes driver diagnostics to the adapter and preserves BookingErrors", async () => {
    const driver = { code: "23P01", constraint: "allocations_no_overlap" };
    const booking = new BookingError("ADAPTER_ERROR", "safe");

    for (const error of [driver, booking]) {
      const execute = () => {
        throw wrap(error);
      };

      await expect(query({ execute }, "SELECT 1", [])).rejects.toBe(error);
    }
  });

  it("rejects malformed results with the sanitized transport error", async () => {
    await expect(
      query({ execute: async () => ({ private: "PRIVATE" }) }, "SELECT 1", []),
    ).rejects.toMatchObject({
      details: { reason: "drizzle_result_invalid", value: "rows" },
    });
  });
});
