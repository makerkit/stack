// Kept identical in @makerkit/entitlements and @makerkit/usage-metering, and with Booking's
// parseInstant rules. It belongs in @makerkit/stack-kit once the kit can take a change.

/** Why an instant was refused, as `details.reason` of an `INVALID_INPUT` error. */
export type InstantRefusal =
  | "invalid_instant"
  | "missing_offset"
  | "sub_millisecond"
  | "out_of_range";

const instant =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?([Zz]|[+-]\d{2}:\d{2})$/;
const withoutOffset = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;

// Epoch milliseconds of 0001-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z, the range
// PostgreSQL timestamptz and every Stack library round-trip.
const minTime = -62_135_596_800_000;
const maxTime = 253_402_300_799_999;

/**
 * Epoch milliseconds of a `Date`, or of an ISO 8601 date-time with seconds optional, at most
 * millisecond precision, and a required `Z` or `±hh:mm` offset (`T` and `Z` in either case).
 * `Date.parse` alone accepts strings such as `"1"` or `"March 7, 2026"` and reads an offset-less
 * date-time in the host's time zone, so the same input would name different instants on
 * different servers. Returns the refusal reason instead of throwing, so each library throws its
 * own error class.
 */
export function readInstant(value: unknown): number | InstantRefusal {
  let time: number;
  if (isDate(value)) {
    time = Date.prototype.getTime.call(value);
    if (Number.isNaN(time)) return "invalid_instant";
  } else if (typeof value === "string") {
    const match = instant.exec(value);
    if (!match) return withoutOffset.test(value) ? "missing_offset" : "invalid_instant";
    const [, year, month, day, hour, minute, second = "0", fraction = "", offset = "Z"] = match;
    if (fraction.length > 3) return "sub_millisecond";
    if (Number(year) === 0) return "out_of_range";
    if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return "invalid_instant";
    // setUTCFullYear avoids Date.UTC's mapping of years 0–99 onto 1900–1999.
    const wallClock = new Date(0);
    wallClock.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
    wallClock.setUTCHours(
      Number(hour),
      Number(minute),
      Number(second),
      Number(fraction.padEnd(3, "0")),
    );
    // An impossible day such as 02-30 rolls over into another month.
    if (
      Number(month) < 1 ||
      Number(month) > 12 ||
      wallClock.getUTCMonth() !== Number(month) - 1 ||
      wallClock.getUTCDate() !== Number(day)
    ) {
      return "invalid_instant";
    }
    let offsetMinutes = 0;
    if (offset !== "Z" && offset !== "z") {
      const hours = Number(offset.slice(1, 3));
      const minutes = Number(offset.slice(4, 6));
      if (hours > 23 || minutes > 59) return "invalid_instant";
      offsetMinutes = (offset.startsWith("+") ? 1 : -1) * (hours * 60 + minutes);
    }
    time = wallClock.getTime() - offsetMinutes * 60_000;
  } else {
    return "invalid_instant";
  }
  return time < minTime || time > maxTime ? "out_of_range" : time;
}

/**
 * Whether `value` is a real Date, including one from another realm such as a `vm` context or an
 * iframe, where `instanceof Date` is false. The internal-slot check, `Date.prototype.getTime`,
 * throws for an object that only inherits from `Date.prototype`.
 */
function isDate(value: unknown): value is Date {
  if (typeof value !== "object" || value === null) return false;
  try {
    Date.prototype.getTime.call(value);
    return true;
  } catch {
    return false;
  }
}
