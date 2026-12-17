import { expect } from "vite-plus/test";
import type { BookingAdapter, BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { ConformanceCase } from "../types.ts";

/** Builds a case; keeps the suite files declarative. */
export function defineCase<Tx>(conformanceCase: ConformanceCase<Tx>): ConformanceCase<Tx> {
  return conformanceCase;
}

export function expectOk(result: CommandResult, bookingId?: string | null): void {
  expect(result).toMatchObject({ ok: true, replayed: false });
  if (bookingId !== undefined) {
    expect(result.ok && result.bookingId).toBe(bookingId);
  }
}

export function expectFailure(result: CommandResult, reason: string): void {
  expect(result).toEqual({ ok: false, reason });
}

/** Runs a command and returns the thrown BookingError code instead of throwing. */
export async function codeOf<Tx>(
  adapter: BookingAdapter<Tx>,
  command: BookingCommand,
): Promise<string | CommandResult> {
  try {
    return await adapter.execute(command);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error) {
      return String(error.code);
    }
    throw error;
  }
}

/** Stored allocations that still block, by resource, in a wide window. */
export async function blockedFor<Tx>(
  adapter: BookingAdapter<Tx>,
  tenantId: string,
  resourceIds: string[],
) {
  const found = await adapter.read.bookings.findBlocking({
    tenantId,
    resourceIds,
    range: {
      startMs: Date.parse("2029-01-01T00:00:00.000Z"),
      endMs: Date.parse("2031-01-01T00:00:00.000Z"),
    },
  });
  return found.blocked;
}

/** Errors that cross the adapter boundary must not carry driver or SQL detail (R1). */
export function expectSanitized(error: unknown): void {
  const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object));
  expect(text).not.toMatch(
    /23P01|40P01|40001|allocations_no_overlap|SELECT |INSERT |UPDATE |sqlstate/i,
  );
}
