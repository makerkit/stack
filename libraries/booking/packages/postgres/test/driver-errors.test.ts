import { BookingError } from "@makerkit/booking";
import { describe, expect, it } from "vite-plus/test";
import {
  driverError,
  isAllocationConflict,
  normalizeDriverError,
} from "../src/internal/driver-errors.ts";

// ADR-0003/0015/0016; PRD 09 DEC012/DEC023.
describe("driver error normalization", () => {
  it.each(["constraint", "constraint_name"])("normalizes %s", (key) => {
    const error = Object.assign(new Error("private driver message"), {
      code: "23P01",
      [key]: "allocations_no_overlap",
    });
    const normalized = normalizeDriverError(error);
    expect(normalized).toEqual({ code: "23P01", constraint: "allocations_no_overlap" });
    expect(isAllocationConflict(normalized)).toBe(true);
  });

  it("prefers constraint and falls back only when it is not a string", () => {
    expect(
      normalizeDriverError({ constraint: "other", constraint_name: "allocations_no_overlap" }),
    ).toEqual({ code: null, constraint: "other" });
    expect(
      normalizeDriverError({ constraint: 123, constraint_name: "allocations_no_overlap" }),
    ).toEqual({ code: null, constraint: "allocations_no_overlap" });
  });

  it.each([
    { code: "23P01", constraint: "another_exclusion" },
    { code: "23P01" },
    { constraint: "allocations_no_overlap" },
    { code: "23505", constraint: "allocations_no_overlap" },
    { code: "23503", constraint: "allocations_no_overlap" },
    { code: "23514", constraint: "allocations_no_overlap" },
    { code: "40P01", constraint: "allocations_no_overlap" },
    { code: "40001", constraint: "allocations_no_overlap" },
    { code: "23p01", constraint: "allocations_no_overlap" },
    { code: "23P01", constraint: "ALLOCATIONS_NO_OVERLAP" },
    { code: "23P01", constraint: "", constraint_name: "allocations_no_overlap" },
  ])("does not translate unrelated failures %#", (error) => {
    expect(isAllocationConflict(normalizeDriverError(error))).toBe(false);
  });

  it.each([null, undefined, "private string", 123, false, 12n, Symbol("private"), {}, []])(
    "accepts arbitrary non-error throws %#",
    (error) => {
      expect(normalizeDriverError(error)).toEqual({ code: null, constraint: null });
      expect(isAllocationConflict(normalizeDriverError(error))).toBe(false);
    },
  );

  it("does not coerce non-string fields", () => {
    const value = {
      toString: () => {
        throw new Error("must not run");
      },
    };
    expect(
      normalizeDriverError({ code: value, constraint: value, constraint_name: value }),
    ).toEqual({ code: null, constraint: null });
  });

  it("handles callable thrown values and inherited driver fields", () => {
    expect(normalizeDriverError(Object.assign(() => {}, { code: "40001" }))).toEqual({
      code: "40001",
      constraint: null,
    });
    const inherited: unknown = Object.create({
      code: "23P01",
      constraint_name: "allocations_no_overlap",
    });
    expect(isAllocationConflict(normalizeDriverError(inherited))).toBe(true);
  });

  it("contains throwing getters and proxy traps", () => {
    const error = {
      get code() {
        throw new Error("private getter");
      },
      get constraint() {
        throw new Error("private getter");
      },
      constraint_name: "allocations_no_overlap",
    };
    expect(normalizeDriverError(error)).toEqual({
      code: null,
      constraint: "allocations_no_overlap",
    });
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error("private proxy");
        },
      },
    );
    expect(normalizeDriverError(proxy)).toEqual({ code: null, constraint: null });
  });

  it("never reads or retains arbitrary driver fields", () => {
    const raw = {
      code: "23P01",
      constraint_name: "allocations_no_overlap",
      get message() {
        throw new Error("must not read message");
      },
      get detail() {
        throw new Error("must not read detail");
      },
      get toJSON() {
        throw new Error("must not serialize driver");
      },
    };
    expect(Object.keys(normalizeDriverError(raw))).toEqual(["code", "constraint"]);
    expect(isAllocationConflict(normalizeDriverError(raw))).toBe(true);
  });
});

describe("sanitized driver failure", () => {
  it("produces a fresh BookingError without driver diagnostics or a cause", () => {
    const raw = Object.assign(new Error("postgres://secret@host/database"), {
      code: "private code",
      constraint: "private constraint",
      sql: "SELECT private",
      parameters: ["attendee@example.com"],
      detail: "private detail",
      cause: new Error("private cause"),
    });
    normalizeDriverError(raw);
    const error = driverError();
    expect(error).toBeInstanceOf(BookingError);
    expect(error).not.toBe(driverError());
    expect(error.toJSON()).toEqual({
      name: "BookingError",
      code: "ADAPTER_ERROR",
      message: "Booking database operation failed.",
      details: { reason: "driver_error", value: "database" },
      retryable: false,
    });
    expect(Object.hasOwn(error, "cause")).toBe(false);
    expect(JSON.parse(JSON.stringify(error))).toEqual(error.toJSON());
    for (const secret of [
      raw.message,
      raw.code,
      raw.constraint,
      raw.sql,
      raw.parameters[0],
      raw.detail,
    ]) {
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(error.stack).not.toContain(secret);
    }
  });
});
