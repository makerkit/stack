import { BookingError, parseInstant, parsePlainDate, parseWallTime } from "@makerkit/booking-core";
import type { JsonObject } from "@makerkit/booking-core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import { validateBookingMetadata, validateMetadata } from "../src/internal/metadata.ts";
import { validatePagination } from "../src/internal/pagination.ts";
import {
  assertArray,
  assertBoolean,
  assertInput,
  assertString,
  boundedPath,
  describeValue,
  parseField,
  validateMinutes,
  validationError,
} from "../src/internal/validation.ts";

function failure(run: () => unknown): BookingError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(BookingError);
    return error as BookingError;
  }

  throw new Error("Expected validation to fail");
}

function schema<Output extends JsonObject>(
  validate: StandardSchemaV1<JsonObject, Output>["~standard"]["validate"],
): StandardSchemaV1<JsonObject, Output> {
  return { "~standard": { version: 1, vendor: "test", validate } };
}

describe("US002 field validation", () => {
  it.each([null, undefined, [], 1, "input", new Date("2026-01-01T00:00:00Z")])(
    "rejects malformed object wrappers: %s",
    (input) => {
      expect(failure(() => assertInput(input)).details).toMatchObject({
        reason: "invalid_input",
        path: [],
      });
    },
  );

  it("accepts plain/null-prototype wrappers and validates structural fields", () => {
    assertInput({});
    assertInput(Object.create(null));
    assertArray([], ["attendees"]);
    assertString("res_1", ["id"]);
    assertBoolean(false, ["shared"]);
    expect(failure(() => assertArray({}, ["attendees"])).details.path).toEqual(["attendees"]);
    expect(failure(() => assertString("", ["id"])).details.path).toEqual(["id"]);
    expect(failure(() => assertString(1, ["id"])).details.reason).toBe("invalid_field");
    expect(failure(() => assertBoolean("true", ["shared"])).details.reason).toBe("invalid_field");
  });

  it.each([undefined, null, "30", -1, 0, 1.5, NaN, Infinity])(
    "rejects invalid positive minutes: %s",
    (value) => {
      expect(failure(() => validateMinutes(value, ["durationMinutes"])).details).toMatchObject({
        reason: "invalid_field",
        path: ["durationMinutes"],
      });
    },
  );

  it("accepts positive safe minutes and nonnegative buffers/notice", () => {
    expect(validateMinutes(30, ["durationMinutes"])).toBe(30);
    expect(validateMinutes(2147483647, ["durationMinutes"])).toBe(2147483647);
    for (const field of ["bufferBeforeMinutes", "bufferAfterMinutes", "minNoticeMinutes"]) {
      expect(validateMinutes(0, [field], { allowZero: true })).toBe(0);
      expect(validateMinutes(5, [field], { allowZero: true })).toBe(5);
      expect(failure(() => validateMinutes(-1, [field], { allowZero: true })).code).toBe(
        "VALIDATION_FAILED",
      );
    }
  });

  it("retains parser reasons and attaches field paths", () => {
    expect(parseField("2026-01-01T10:00:00+02:00", ["startsAt"], parseInstant)).toBe(
      "2026-01-01T08:00:00.000Z",
    );
    expect(
      failure(() => parseField("2026-01-01T10:00", ["startsAt"], parseInstant)).details,
    ).toEqual({
      reason: "missing_offset",
      value: "string",
      path: ["startsAt"],
    });
    expect(
      failure(() => parseField("2026-02-30", ["overrides", 0, "date"], parsePlainDate)).details
        .reason,
    ).toBe("invalid_date");
    expect(
      failure(() => parseField("24:00", ["rules", 0, "start"], parseWallTime)).details.reason,
    ).toBe("end_only_time");
  });

  it("preserves infrastructure errors and supplies a fallback for missing parser reasons", () => {
    const infrastructure = new BookingError("ADAPTER_ERROR", "unavailable");
    expect(() =>
      parseField("x", [], () => {
        throw infrastructure;
      }),
    ).toThrow(infrastructure);
    const error = failure(() =>
      parseField("x", [], () => {
        throw new BookingError("VALIDATION_FAILED", "bad");
      }),
    );
    expect(error.details.reason).toBe("invalid_field");
  });

  it("bounds diagnostics without echoing input or calling serialization hooks", () => {
    const toJSON = vi.fn(() => {
      throw new Error("secret");
    });
    const error = validationError("invalid_field", { secret: "private@example.com", toJSON }, [
      "x".repeat(100),
      NaN,
      ...Array<string>(100).fill("field"),
    ]);
    expect(error.details.value).toBe("object");
    expect(JSON.stringify(error.toJSON())).not.toContain("private");
    expect(toJSON).not.toHaveBeenCalled();
    expect(boundedPath(["x".repeat(100), Infinity])).toEqual(["x".repeat(64), "index"]);
    expect(error.details.path).toHaveLength(32);
    expect(describeValue(null)).toBe("null");
    expect(describeValue(42)).toBe("42");
    expect(describeValue("secret")).toBe("string");
  });
});

describe("US002 pagination", () => {
  it("defaults to 50, accepts boundaries and preserves opaque cursors", () => {
    expect(validatePagination({})).toEqual({ limit: 50 });
    expect(validatePagination({ limit: 1 })).toEqual({ limit: 1 });
    expect(validatePagination({ limit: 100, cursor: "opaque-cursor" })).toEqual({
      limit: 100,
      cursor: "opaque-cursor",
    });
    expect(validatePagination({ cursor: "x".repeat(16 * 1024) }).cursor).toHaveLength(16 * 1024);
  });

  it.each([null, "50", 0, -1, 101, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])(
    "rejects invalid page limits without clamping: %s",
    (limit) => {
      expect(failure(() => validatePagination({ limit })).details).toMatchObject({
        reason: "invalid_limit",
        path: ["limit"],
      });
    },
  );

  it.each([null, 3, "", "x".repeat(16 * 1024 + 1)])(
    "rejects malformed or oversized cursors",
    (cursor) => {
      expect(failure(() => validatePagination({ cursor })).details).toMatchObject({
        reason: "invalid_cursor",
        path: ["cursor"],
      });
    },
  );

  it("checks the input wrapper", () => {
    expect(failure(() => validatePagination(null)).details.reason).toBe("invalid_input");
  });
});

describe("US002 JSON metadata", () => {
  it("defaults omission to an object and detaches valid JSON including shared references", () => {
    const shared = { values: [null, true, false, "text", 1.5] };
    const input = { first: shared, second: shared };
    const result = validateMetadata(input);
    expect(validateMetadata(undefined)).toEqual({});
    expect(result).toEqual(input);
    expect(result).not.toBe(input);
    shared.values.push("changed");
    expect(result).not.toEqual(input);
    expect(validateMetadata(Object.assign(Object.create(null), { key: 1 }))).toEqual({ key: 1 });
  });

  it.each([
    null,
    [],
    "text",
    5,
    { value: undefined },
    { value: 1n },
    { value: NaN },
    { value: Infinity },
    { value: Symbol("secret") },
    { value: () => 1 },
    { value: new Date("2026-01-01T00:00:00Z") },
    { value: new Map() },
    { value: [undefined] },
    { value: Array(1) },
  ])("rejects non-JSON input before persistence", (value) => {
    expect(failure(() => validateMetadata(value)).details.reason).toBe("invalid_metadata");
  });

  it("rejects cycles with a bounded nested path", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(failure(() => validateMetadata({ nested: [cyclic] })).details.path).toEqual([
      "metadata",
      "nested",
      0,
      "self",
    ]);
  });

  it("rejects hooks, accessors, symbol properties and custom array properties without invoking them", () => {
    const getter = vi.fn(() => "secret");
    const toJSON = vi.fn(() => ({}));
    const accessor = Object.defineProperty({}, "secret", { get: getter, enumerable: true });
    const cases = [
      accessor,
      { toJSON },
      { [Symbol("secret")]: 1 },
      { list: Object.assign([1], { extra: 2 }) },
    ];
    for (const input of cases) {
      expect(failure(() => validateMetadata(input)).details.reason).toBe("invalid_metadata");
    }
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
  });

  it("rejects a sparse array disguised with a noncanonical index", () => {
    const values: unknown[] = [1];
    values.length = 2;
    Object.defineProperty(values, "01", { value: 2, enumerable: true });

    expect(failure(() => validateMetadata({ values })).details.reason).toBe("invalid_metadata");
  });

  it("sanitizes reflection failures and safely preserves __proto__ keys", () => {
    const proxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("SQL secret");
        },
      },
    );
    const error = failure(() => validateMetadata(proxy));
    expect(error.details.reason).toBe("invalid_metadata");
    expect(JSON.stringify(error)).not.toContain("SQL secret");
    const input: unknown = JSON.parse('{"__proto__":{"safe":true}}');
    const output = validateMetadata(input);
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(Object.hasOwn(output, "__proto__")).toBe(true);
    expect(output).toEqual(input);
  });

  it("supports depth-64 JSON without overflowing the call stack", () => {
    let value: JsonObject = {};
    for (let index = 0; index < 63; index += 1) {
      value = { nested: value };
    }
    expect(() => validateMetadata(value)).not.toThrow();
  });
});

describe("US002 Standard Schema metadata", () => {
  it("awaits exactly once, preserves typed input/output and isolates schema mutation", async () => {
    type Input = { count: string };
    type Output = { count: number };
    const validate = vi.fn(async (value: unknown) => {
      await Promise.resolve();
      const input = value as Input;
      const count = Number(input.count);
      input.count = "mutated";
      return { value: { count } };
    });
    const typed: StandardSchemaV1<Input, Output> = {
      "~standard": { version: 1, vendor: "test", validate },
    };
    const original = { count: "42" };
    const result = await validateBookingMetadata(original, typed);
    expectTypeOf(result.input).toEqualTypeOf<Input>();
    expectTypeOf(result.output).toEqualTypeOf<Output>();
    expect(result).toEqual({ input: { count: "42" }, output: { count: 42 } });
    expect(original.count).toBe("42");
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it("passes the default object to schemas and reuses detached results without a schema", async () => {
    const validate = vi.fn(() => ({ value: { defaulted: true } }));
    expect(await validateBookingMetadata(undefined, schema(validate))).toEqual({
      input: {},
      output: { defaulted: true },
    });
    expect(validate).toHaveBeenCalledWith({});
    const result = await validateBookingMetadata({ nested: [1] });
    expect(result.input).toEqual(result.output);
    expect(result.input).toBe(result.output);
  });

  it("rejects invalid JSON before running schemas", async () => {
    const validate = vi.fn(() => ({ value: {} }));
    await expect(
      validateBookingMetadata({ bad: undefined }, schema(validate)),
    ).rejects.toMatchObject({ details: { reason: "invalid_metadata" } });
    expect(validate).not.toHaveBeenCalled();
  });

  it("prefixes nested issue paths and sanitizes messages and unsupported keys", async () => {
    const validator = schema(() => ({
      issues: [
        { message: "private@example.com", path: ["nested", { key: 0 }, { key: "email" }] },
        { message: "secret", path: [Symbol("private")] },
        { message: "root issue" },
      ],
    }));
    try {
      await validateBookingMetadata({}, validator);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(BookingError);
      const details = (error as BookingError).details;
      expect(details.reason).toBe("metadata_invalid");
      expect(details.issues).toEqual([
        { path: ["metadata", "nested", 0, "email"], message: "Invalid metadata field" },
        { path: ["metadata", "key"], message: "Invalid metadata field" },
        { path: ["metadata"], message: "Invalid metadata field" },
      ]);
      expect(JSON.stringify(error)).not.toContain("private");
    }
  });

  it("bounds issue counts, depth and segment lengths", async () => {
    const issues = Array.from({ length: 100 }, () => ({
      message: "secret".repeat(1000),
      path: Array<string>(100).fill("x".repeat(1000)),
    }));
    await expect(
      validateBookingMetadata(
        {},
        schema(() => ({ issues })),
      ),
    ).rejects.toMatchObject({
      details: {
        issues: Array.from({ length: 20 }, () => ({
          message: "Invalid metadata field",
          path: ["metadata", ...Array<string>(31).fill("x".repeat(64))],
        })),
      },
    });
  });

  it.each([false, true])("sanitizes validator exceptions (async: %s)", async (asyncFailure) => {
    const validate = () => {
      const error = new Error("SQL and contact secrets");
      if (asyncFailure) return Promise.reject(error);
      throw error;
    };
    await expect(validateBookingMetadata({}, schema(validate))).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "metadata_validation_failed", path: ["metadata"] },
    });
  });

  it.each([undefined, null, [], { invalid: undefined }, new Date("2026-01-01T00:00:00Z")])(
    "rejects invalid schema output",
    async (value) => {
      // A JS validator may violate its declared output contract at runtime.
      const validator = schema(() => ({ value: value as unknown as JsonObject }));
      await expect(validateBookingMetadata({}, validator)).rejects.toMatchObject({
        details: { reason: "invalid_metadata" },
      });
    },
  );
});
