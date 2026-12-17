import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { BookingError, ERROR_CODES, isBookingError } from "../src/errors.ts";
import type {
  BookingErrorDetails,
  BookingErrorJSON,
  BookingErrorJson,
  BookingErrorCode,
  BookingErrorDetailsFor,
  ValidationFailedReason,
} from "../src/errors.ts";

describe("BookingError (US006)", () => {
  it("exposes the twelve MVP codes in order", () => {
    expect(ERROR_CODES).toEqual([
      "VALIDATION_FAILED",
      "NOT_FOUND",
      "SLOT_UNAVAILABLE",
      "OUTSIDE_AVAILABILITY",
      "MIN_NOTICE_VIOLATION",
      "OUTSIDE_BOOKING_WINDOW",
      "INVALID_TRANSITION",
      "VERSION_CONFLICT",
      "IDEMPOTENCY_KEY_REUSED",
      "CONCURRENCY_RETRY_EXHAUSTED",
      "SCHEMA_OUTDATED",
      "ADAPTER_ERROR",
    ]);
  });

  it("constructs an Error with typed fields and explicit retryability", () => {
    const details = { resourceIds: ["resource-1"], attempts: 3 };
    const error = new BookingError("SLOT_UNAVAILABLE", "Slot was taken", {
      details,
      retryable: true,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(BookingError);
    expect(error.name).toBe("BookingError");
    expect(error.message).toBe("Slot was taken");
    expect(error.code).toBe("SLOT_UNAVAILABLE");
    expect(error.details).toEqual(details);
    expect(error.retryable).toBe(true);
    expectTypeOf(error.code).toEqualTypeOf<"SLOT_UNAVAILABLE">();
    expectTypeOf<BookingError["code"]>().toEqualTypeOf<BookingErrorCode>();
  });

  it("defaults details to an empty object and retryable to false", () => {
    const error = new BookingError("NOT_FOUND", "Missing booking");
    expect(error.details).toEqual({});
    expect(error.retryable).toBe(false);
    expect(Object.hasOwn(error, "cause")).toBe(false);
    expect(new BookingError("NOT_FOUND", "Missing", { retryable: false }).retryable).toBe(false);
  });

  it("EC001: serializes only client fields while retaining the server-side cause", () => {
    const cause = new Error("SQL password=secret");
    const error = new BookingError("ADAPTER_ERROR", "Storage unavailable", {
      cause,
      details: { operation: "read" },
    });

    expect(error.cause).toBe(cause);
    expect(error.stack).toBeTypeOf("string");
    expect(error.toJSON()).toEqual({
      name: "BookingError",
      code: "ADAPTER_ERROR",
      message: "Storage unavailable",
      details: { operation: "read" },
      retryable: false,
    });
    expect(error.toJSON()).not.toHaveProperty("stack");
    expect(error.toJSON()).not.toHaveProperty("cause");
    expect(JSON.stringify(error)).not.toContain("secret");
    expectTypeOf(error.toJSON()).toEqualTypeOf<BookingErrorJSON<"ADAPTER_ERROR">>();
  });

  it("EC002: copies nested details and round-trips through JSON", () => {
    const details = { nested: { values: ["one", 2, true, null] } };
    const error = new BookingError("ADAPTER_ERROR", "Invalid input", { details });
    details.nested.values.push("later");

    expect(error.details).toEqual({ nested: { values: ["one", 2, true, null] } });
    expect(error.details).not.toBe(details);
    expect(JSON.parse(JSON.stringify(error))).toEqual(error.toJSON());
  });

  it("EC002: normalizes Date, function, undefined and non-finite numbers from JS callers", () => {
    const details = {
      date: new Date("2026-01-01T12:00:00.000Z"),
      callback: () => "omit",
      absent: undefined,
      values: [undefined, () => "omit", Number.NaN, Number.POSITIVE_INFINITY],
      nested: { absent: undefined, keep: "yes" },
    } as unknown as BookingErrorDetails;
    const error = new BookingError("ADAPTER_ERROR", "Invalid input", { details });

    expect(error.details).toEqual({
      date: "2026-01-01T12:00:00.000Z",
      values: [null, null, null, null],
      nested: { keep: "yes" },
    });
    expect(JSON.parse(JSON.stringify(error))).toEqual(error.toJSON());
  });

  it("EC002: replaces circular details without throwing", () => {
    const details: { self?: unknown } = {};
    details.self = details;
    const error = new BookingError("ADAPTER_ERROR", "Circular details", {
      details: details as BookingErrorDetails,
    });
    expect(error.details).toEqual({ unserializable: true });
    expect(JSON.parse(JSON.stringify(error))).toEqual(error.toJSON());
  });

  it("EC002: replaces BigInt details without throwing", () => {
    const error = new BookingError("ADAPTER_ERROR", "BigInt details", {
      details: { value: 1n } as unknown as BookingErrorDetails,
    });
    expect(error.details).toEqual({ unserializable: true });
    expect(JSON.parse(JSON.stringify(error))).toEqual(error.toJSON());
  });

  it("EC002: accepts JSON-only types and rejects non-JSON values at compile time", () => {
    expectTypeOf<BookingErrorDetails>().toEqualTypeOf<{
      readonly [key: string]: BookingErrorJson;
    }>();
    const valid: BookingErrorDetails = { list: ["text", 1, false, null, { nested: true }] };
    // @ts-expect-error Dates must be converted to JSON strings by typed callers.
    const date: BookingErrorDetails = { date: new Date("2026-01-01T00:00:00.000Z") };
    // @ts-expect-error Functions are not JSON values.
    const callback: BookingErrorDetails = { callback: () => "value" };
    // @ts-expect-error Undefined is not a JSON value.
    const missing: BookingErrorDetails = { missing: undefined };
    // @ts-expect-error BigInts are not JSON values.
    const bigint: BookingErrorDetails = { bigint: 1n };
    expect(valid.list).toEqual(["text", 1, false, null, { nested: true }]);
    expect([date, callback, missing, bigint]).toHaveLength(4);
  });

  it("always provides a validation reason, including a policy refusal without details", () => {
    const error = new BookingError("VALIDATION_FAILED", "Add an attendee");
    expect(error.details.reason).toBe("invalid_field");
    expect(error.toJSON().details.reason).toBe("invalid_field");
    const legacy = {
      [Symbol.for("@makerkit/booking/BookingError")]: true,
      code: "VALIDATION_FAILED",
      details: {},
    };
    expect(isBookingError(legacy)).toBe(true);
    expect(isBookingError(legacy, "VALIDATION_FAILED")).toBe(false);
  });

  it("narrows details.reason to the documented union for VALIDATION_FAILED", () => {
    const value: unknown = new BookingError("VALIDATION_FAILED", "Invalid", {
      details: { reason: "schedule_required", value: "string" },
    });
    expect(isBookingError(value, "VALIDATION_FAILED")).toBe(true);
    if (isBookingError(value, "VALIDATION_FAILED")) {
      expectTypeOf(value.details.reason).toEqualTypeOf<ValidationFailedReason>();
      expect(value.details.reason).toBe("schedule_required");
    }
    // @ts-expect-error VALIDATION_FAILED details must carry a documented reason.
    const typo = new BookingError("VALIDATION_FAILED", "Invalid", { details: { reason: "nope" } });
    expect(typo.code).toBe("VALIDATION_FAILED");
    expectTypeOf<BookingErrorDetailsFor<"NOT_FOUND">>().toEqualTypeOf<BookingErrorDetails>();
  });

  it("EC003: recognizes real errors and narrows matching codes", () => {
    const value: unknown = new BookingError("NOT_FOUND", "Missing");
    expect(isBookingError(value)).toBe(true);
    expect(isBookingError(value, "NOT_FOUND")).toBe(true);
    expect(isBookingError(value, "SLOT_UNAVAILABLE")).toBe(false);
    if (isBookingError(value)) {
      expectTypeOf(value).toEqualTypeOf<BookingError>();
    }
    if (isBookingError(value, "NOT_FOUND")) {
      expectTypeOf(value.code).toEqualTypeOf<"NOT_FOUND">();
    }
  });

  it("EC003: recognizes a separately loaded copy without instanceof", () => {
    const separate: object = Object.assign(Object.create(Error.prototype), {
      name: "BookingError",
      code: "NOT_FOUND",
      message: "From another copy",
      details: {},
      retryable: false,
    });
    Object.defineProperty(separate, Symbol.for("@makerkit/booking/BookingError"), { value: true });

    expect(separate instanceof BookingError).toBe(false);
    expect(isBookingError(separate)).toBe(true);
    expect(isBookingError(separate, "NOT_FOUND")).toBe(true);
  });

  it("EC003: stores a non-enumerable shared symbol brand", () => {
    const error = new BookingError("NOT_FOUND", "Missing");
    const brand = Symbol.for("@makerkit/booking/BookingError");
    expect(Object.getOwnPropertyDescriptor(error, brand)).toMatchObject({
      value: true,
      enumerable: false,
    });
    expect(Object.prototype.propertyIsEnumerable.call(error, brand)).toBe(false);
  });

  it("EC003: rejects unbranded values and incorrect brands", () => {
    for (const value of [
      new Error("ordinary"),
      {},
      { name: "BookingError", code: "NOT_FOUND" },
      null,
      undefined,
      "BookingError",
      1,
      true,
      () => undefined,
      { [Symbol.for("@makerkit/booking/BookingError")]: false },
    ]) {
      expect(isBookingError(value)).toBe(false);
    }
    expect(
      isBookingError({ [Symbol.for("@makerkit/booking/BookingError")]: true }, "NOT_FOUND"),
    ).toBe(false);
  });

  it("EC010: compiles an exhaustive code switch with a default for future codes", () => {
    function handle(error: BookingError): string {
      switch (error.code) {
        case "VALIDATION_FAILED":
        case "NOT_FOUND":
        case "SLOT_UNAVAILABLE":
        case "OUTSIDE_AVAILABILITY":
        case "MIN_NOTICE_VIOLATION":
        case "OUTSIDE_BOOKING_WINDOW":
        case "INVALID_TRANSITION":
        case "VERSION_CONFLICT":
        case "IDEMPOTENCY_KEY_REUSED":
        case "CONCURRENCY_RETRY_EXHAUSTED":
        case "SCHEMA_OUTDATED":
        case "ADAPTER_ERROR":
          return error.code;
        default:
          expectTypeOf(error.code).toEqualTypeOf<never>();
          return "Unknown error";
      }
    }
    for (const code of ERROR_CODES) {
      expect(handle(new BookingError(code, "Failure"))).toBe(code);
    }
  });
});
