import { expect, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import { parseInstant, toEpochMs } from "../../src/time/instant.ts";
import { describeInput } from "../../src/time/validation.ts";

const hostileInputs = [
  {
    name: "throwing Symbol.toStringTag getter",
    value: {
      get [Symbol.toStringTag](): string {
        throw new Error("Hostile tag getter");
      },
    },
  },
  {
    name: "throwing Proxy get trap",
    value: new Proxy(
      {},
      {
        get() {
          throw new Error("Hostile get trap");
        },
      },
    ),
  },
];

it.each(hostileInputs)("CO2 describes $name without invoking caller code unsafely", ({ value }) => {
  expect(describeInput(value)).toBe("object");
});

it.each(hostileInputs)("CO2 maps $name to invalid_instant", ({ value }) => {
  const input = value as unknown as Date;

  for (const parse of [toEpochMs, parseInstant]) {
    expect(() => parse(input)).toThrowError(BookingError);
    expect(() => parse(input)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_instant", value: "object" },
      }),
    );
  }
});
