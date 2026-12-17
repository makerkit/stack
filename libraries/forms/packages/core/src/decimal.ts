const MAX_PRECISION = 38;

const roundingModes = ["exact", "half_even", "half_up", "toward_zero", "floor", "ceiling"] as const;

export type DecimalRounding = (typeof roundingModes)[number];

export function isDecimalRounding(value: unknown): value is DecimalRounding {
  return roundingModes.some((mode) => mode === value);
}

export interface DecimalFormat {
  readonly precision: number;
  readonly scale: number;
}

export function parseDecimalFormat(precision: unknown, scale: unknown): DecimalFormat | null {
  if (
    typeof precision !== "number" ||
    !Number.isInteger(precision) ||
    precision < 1 ||
    precision > MAX_PRECISION ||
    typeof scale !== "number" ||
    !Number.isInteger(scale) ||
    scale < 0 ||
    scale > precision
  ) {
    return null;
  }

  return { precision, scale };
}

function decimalParts(value: unknown) {
  if (typeof value !== "string" || value.length > MAX_PRECISION + 3) return null;

  const match = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(value);
  if (!match || match[0] !== value) return null;

  const [, sign = "", integer = "", fraction = ""] = match;
  return { sign, integer, fraction };
}

export function normalizeDecimal(value: unknown, format: DecimalFormat): string | null {
  if (!parseDecimalFormat(format.precision, format.scale)) return null;

  const parts = decimalParts(value);
  if (!parts) return null;

  const { precision, scale } = format;
  const integerDigits = parts.integer === "0" ? 0 : parts.integer.length;
  if (integerDigits > precision - scale || parts.fraction.length > scale) return null;

  const fraction = parts.fraction.padEnd(scale, "0");
  const negative = parts.sign === "-" && (parts.integer !== "0" || /[1-9]/.test(fraction));
  const sign = negative ? "-" : "";
  return scale === 0 ? sign + parts.integer : `${sign}${parts.integer}.${fraction}`;
}

export interface DecimalValue {
  readonly units: bigint;
  readonly scale: number;
}

export function readDecimalValue(value: unknown): DecimalValue | null {
  const parts = decimalParts(value);
  if (!parts) return null;

  return {
    units: BigInt(parts.sign + parts.integer + parts.fraction),
    scale: parts.fraction.length,
  };
}

export function alignDecimal(value: DecimalValue, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}

export function divideDecimal(
  left: DecimalValue,
  right: DecimalValue,
  scale: number,
  rounding: DecimalRounding,
): DecimalValue | null {
  if (right.units === 0n) return null;

  const shift = scale + right.scale - left.scale;
  let numerator = left.units;
  let denominator = right.units;
  if (shift >= 0) numerator *= 10n ** BigInt(shift);
  else denominator *= 10n ** BigInt(-shift);

  // A positive divisor makes the sign of the remainder match the exact result.
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }

  const units = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return { units, scale };

  switch (rounding) {
    case "exact":
      return null;
    case "toward_zero":
      return { units, scale };
    case "floor":
      return { units: remainder < 0n ? units - 1n : units, scale };
    case "ceiling":
      return { units: remainder > 0n ? units + 1n : units, scale };
    case "half_even":
    case "half_up": {
      const doubled = 2n * (remainder < 0n ? -remainder : remainder);
      const roundAwayFromZero =
        doubled > denominator ||
        (doubled === denominator && (rounding === "half_up" || units % 2n !== 0n));
      if (!roundAwayFromZero) return { units, scale };

      return { units: units + (remainder < 0n ? -1n : 1n), scale };
    }
  }
}

export function compareDecimalValues(left: unknown, right: unknown): number | undefined {
  const first = readDecimalValue(left);
  const second = readDecimalValue(right);
  if (!first || !second) return undefined;

  const scale = Math.max(first.scale, second.scale);
  const firstUnits = alignDecimal(first, scale);
  const secondUnits = alignDecimal(second, scale);
  if (firstUnits < secondUnits) return -1;
  if (firstUnits > secondUnits) return 1;
  return 0;
}

export function fitDecimal(value: DecimalValue, format: DecimalFormat): string | null {
  if (!parseDecimalFormat(format.precision, format.scale)) return null;

  let units: bigint;
  if (value.scale <= format.scale) {
    units = alignDecimal(value, format.scale);
  } else {
    const factor = 10n ** BigInt(value.scale - format.scale);
    if (value.units % factor !== 0n) return null;
    units = value.units / factor;
  }

  const digits = (units < 0n ? -units : units).toString();
  if (digits.length > format.precision) return null;

  const sign = units < 0n ? "-" : "";
  if (format.scale === 0) return sign + digits;

  const padded = digits.padStart(format.scale + 1, "0");
  const integer = padded.slice(0, -format.scale);
  const fraction = padded.slice(-format.scale);
  return `${sign}${integer}.${fraction}`;
}
