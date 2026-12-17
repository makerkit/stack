import { describe, expect, it } from "vite-plus/test";
import { BookingError } from "../src/errors.ts";
import type { BookingErrorDetails } from "../src/errors.ts";

describe("CT3 error details regressions", () => {
  it.each([
    [1, 2],
    { toJSON: () => "x" },
    { toJSON: () => null },
    { toJSON: () => [1, 2] },
    { toJSON: () => undefined },
  ])("replaces non-object JSON details case %#", (details) => {
    const error = new BookingError("ADAPTER_ERROR", "Invalid input", {
      details: details as unknown as BookingErrorDetails,
    });

    expect(error.details).toEqual({ unserializable: true });
    expect(error.toJSON().details).toEqual({ unserializable: true });
  });

  it("returns independently mutable deep copies on every toJSON call", () => {
    const error = new BookingError("ADAPTER_ERROR", "Invalid input", {
      details: { nested: { values: [1, 2] } },
    });
    const first = error.toJSON();
    const second = error.toJSON();
    const mutable = first.details as { nested: { values: number[] } };
    mutable.nested.values.push(3);

    expect(first.details).not.toBe(error.details);
    expect(second.details).not.toBe(error.details);
    expect(second.details).not.toBe(first.details);
    expect(second.details).toEqual({ nested: { values: [1, 2] } });
    expect(error.details).toEqual(second.details);
    expect(error.toJSON().details).toEqual(second.details);
  });
});
