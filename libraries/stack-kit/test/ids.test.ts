import { describe, expect, test } from "vite-plus/test";
import { assertId, isStackError, StackError, validateId } from "../src/index.ts";

describe("validateId", () => {
  test.each([
    ["a"],
    ["tenant_123"],
    ["550e8400-e29b-41d4-a716-446655440000"],
    ["x".repeat(255)],
    ["emoji 👍 and spaces"],
    ["ünïcødé"],
  ])("accepts %j", (value) => {
    expect(validateId(value)).toBeNull();
  });

  test.each([
    [42, "not_string"],
    [null, "not_string"],
    [undefined, "not_string"],
    ["", "empty"],
    ["x".repeat(256), "too_long"],
    ["lone \uD800 surrogate", "malformed_unicode"],
    ["nul\0byte", "control_character"],
    ["new\nline", "control_character"],
    ["tab\t", "control_character"],
    ["del\u007F", "control_character"],
    ["c1\u0085", "control_character"],
  ])("rejects %j as %s", (value, reason) => {
    expect(validateId(value)).toBe(reason);
  });

  test("counts UTF-16 code units, so 128 emoji (256 units) are too long", () => {
    expect(validateId("👍".repeat(127))).toBeNull();
    expect(validateId("👍".repeat(128))).toBe("too_long");
  });
});

describe("assertId", () => {
  test("returns for a valid ID", () => {
    const value: unknown = "abc";
    assertId(value, "tenantId");
    expect(value.length).toBe(3);
  });

  test("throws INVALID_INPUT with path and reason but not the value", () => {
    let caught: unknown;
    try {
      assertId("secret\nvalue", "actorId");
    } catch (error) {
      caught = error;
    }
    expect(isStackError(caught, "INVALID_INPUT")).toBe(true);
    expect((caught as StackError).details).toEqual({
      path: "actorId",
      reason: "control_character",
    });
    expect(JSON.stringify(caught)).not.toContain("secret");
  });

  test("throws the library's own error when given a factory", () => {
    class LibError extends StackError<"INVALID_INPUT"> {
      override readonly name = "LibError";
    }
    expect(() =>
      assertId(
        "",
        "id",
        (issue) => new LibError("INVALID_INPUT", "Bad.", { details: { ...issue } }),
      ),
    ).toThrow(
      expect.objectContaining({ name: "LibError", details: { path: "id", reason: "empty" } }),
    );
  });
});
