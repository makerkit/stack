import { describe, expect, expectTypeOf, test } from "vite-plus/test";
import { createErrorGuard, isStackError, StackError } from "../src/index.ts";
import type { JsonObject } from "../src/index.ts";

type ApprovalsErrorCode = "NOT_FOUND" | "INVALID_INPUT";

class ApprovalsError extends StackError<ApprovalsErrorCode> {
  override readonly name = "ApprovalsError";
}

const isApprovalsError = createErrorGuard<ApprovalsError>("ApprovalsError");

describe("StackError", () => {
  test("carries name, code, retryable and a deep copy of details", () => {
    const details = { path: "tenantId", nested: { list: [1, "two", null] } };
    const error = new ApprovalsError("INVALID_INPUT", "Invalid tenant.", {
      details,
      retryable: true,
    });
    details.nested.list.push(3);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ApprovalsError");
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.retryable).toBe(true);
    expect(error.details).toEqual({ path: "tenantId", nested: { list: [1, "two", null] } });
  });

  test("defaults to the StackError name, empty details and not retryable", () => {
    const error = new StackError("SOME_CODE", "Message.");
    expect(error.name).toBe("StackError");
    expect(error.details).toEqual({});
    expect(error.retryable).toBe(false);
  });

  test("replaces unserializable details", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const error = new StackError("X", "m", { details: cyclic as JsonObject });
    expect(error.details).toEqual({ unserializable: true });

    const scalar = new StackError("X", "m", { details: { toJSON: () => 1 } as never });
    expect(scalar.details).toEqual({ unserializable: true });
  });

  test("toJSON omits stack and cause and copies details", () => {
    const cause = new Error("secret driver detail");
    const error = new ApprovalsError("NOT_FOUND", "Not found.", {
      details: { id: "a" },
      cause,
    });
    expect(error.cause).toBe(cause);

    const json = error.toJSON();
    expect(json).toEqual({
      name: "ApprovalsError",
      code: "NOT_FOUND",
      message: "Not found.",
      details: { id: "a" },
      retryable: false,
    });
    expect(json.details).not.toBe(error.details);
    expect(JSON.stringify(error)).not.toContain("secret");
  });
});

describe("guards", () => {
  test("isStackError recognizes subclasses and narrows by code", () => {
    const error: unknown = new ApprovalsError("NOT_FOUND", "Not found.");
    expect(isStackError(error)).toBe(true);
    expect(isStackError(error, "NOT_FOUND")).toBe(true);
    expect(isStackError(error, "OTHER")).toBe(false);
    expect(isStackError(new Error("plain"))).toBe(false);
    expect(isStackError(null)).toBe(false);
    if (isStackError(error, "NOT_FOUND")) expectTypeOf(error.code).toEqualTypeOf<"NOT_FOUND">();
  });

  test("a library guard checks the class name and narrows its codes", () => {
    const error: unknown = new ApprovalsError("NOT_FOUND", "Not found.");
    expect(isApprovalsError(error)).toBe(true);
    expect(isApprovalsError(error, "NOT_FOUND")).toBe(true);
    expect(isApprovalsError(error, "INVALID_INPUT")).toBe(false);
    expect(isApprovalsError(new StackError("NOT_FOUND", "Base."))).toBe(false);

    if (isApprovalsError(error, "NOT_FOUND")) {
      expectTypeOf(error).toExtend<ApprovalsError>();
      expectTypeOf(error.code).toEqualTypeOf<"NOT_FOUND">();
    }
    // @ts-expect-error codes outside the library's union do not compile
    isApprovalsError(error, "TYPO");
  });

  test("guards recognize errors from another loaded copy through the shared brand", () => {
    // Simulates a second copy: a distinct class whose instances carry the same Symbol.for brand.
    const foreign = Object.assign(Object.create(Error.prototype) as Error, {
      name: "ApprovalsError",
      code: "NOT_FOUND",
    });
    Object.defineProperty(foreign, Symbol.for("@makerkit/stack-kit/StackError"), { value: true });

    expect(foreign instanceof ApprovalsError).toBe(false);
    expect(isApprovalsError(foreign, "NOT_FOUND")).toBe(true);
    expect(isStackError(foreign)).toBe(true);
  });

  test("an object that merely looks like an error is rejected", () => {
    expect(isStackError({ name: "ApprovalsError", code: "NOT_FOUND" })).toBe(false);
    expect(isApprovalsError({ name: "ApprovalsError", code: "NOT_FOUND" })).toBe(false);
  });
});
