import { expect } from "vite-plus/test";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import { BLOCKED_MINUTES, LISTED_SLOT_LIMIT, slotInstant, slotMs } from "./ops.ts";
import type { Op, Outcome, Run } from "./ops.ts";

interface ModelBooking {
  id: string;
  resource: string;
  slot: number;
  status: "confirmed" | "cancelled";
  version: number;
}

/** A deliberately naive reference: a list of bookings and an O(n^2) overlap scan. */
export class ReferenceModel {
  private readonly bookings: ModelBooking[] = [];

  private overlaps(slotA: number, slotB: number): boolean {
    const startA = slotMs(slotA);
    const startB = slotMs(slotB);
    const length = BLOCKED_MINUTES * 60_000;
    return startA < startB + length && startB < startA + length;
  }

  private free(resource: string, slot: number, ignoreId: string | null): boolean {
    return !this.bookings.some(
      (booking) =>
        booking.resource === resource &&
        booking.status === "confirmed" &&
        booking.id !== ignoreId &&
        this.overlaps(booking.slot, slot),
    );
  }

  /** The outcome the service must produce for `op`, updating the model when it succeeds. */
  expect(op: Op, ids: string[], newId: string): Outcome {
    if (op.kind === "create") {
      if (!this.free(op.resource, op.slot, null)) return { ok: false, code: "SLOT_UNAVAILABLE" };
      const id = newId;
      this.bookings.push({
        id,
        resource: op.resource,
        slot: op.slot,
        status: "confirmed",
        version: 1,
      });
      return this.view(id);
    }

    if (op.kind === "list") {
      const slots: string[] = [];
      for (let slot = 0; slot <= LISTED_SLOT_LIMIT; slot++) {
        if (this.free(op.resource, slot, null)) slots.push(slotInstant(slot));
      }
      return { ok: true, slots };
    }

    const id = ids[op.pick % Math.max(ids.length, 1)];
    const target = this.bookings.find((booking) => booking.id === id);
    if (id === undefined || target === undefined) return { ok: true, skipped: true };

    if (target.status === "cancelled") return { ok: false, code: "INVALID_TRANSITION" };

    if (op.kind === "cancel") {
      target.status = "cancelled";
      target.version++;
      return this.view(id);
    }

    if (!this.free(target.resource, op.slot, id)) return { ok: false, code: "SLOT_UNAVAILABLE" };
    target.slot = op.slot;
    target.version++;
    return this.view(id);
  }

  private view(id: string): Outcome {
    const booking = this.bookings.find((candidate) => candidate.id === id)!;
    return {
      ok: true,
      booking: {
        id,
        startsAt: slotInstant(booking.slot),
        endsAt: new Date(slotMs(booking.slot) + 30 * 60_000).toISOString(),
        status: booking.status,
        version: booking.version,
      },
    };
  }

  /** Blocked ranges the model expects, as "resource:bookingId:start:end" strings. */
  blockedRanges(): string[] {
    return this.bookings
      .filter((booking) => booking.status === "confirmed")
      .map((booking) => {
        const start = slotMs(booking.slot);
        return `${booking.resource}:${booking.id}:${start}:${start + BLOCKED_MINUTES * 60_000}`;
      })
      .sort();
  }
}

/** Reads what the adapter actually blocks, in the model's string form. */
export async function storedBlockedRanges<Tx>(
  adapter: BookingAdapter<Tx>,
  tenantId: string,
): Promise<string[]> {
  const { blocked } = await adapter.read.bookings.findBlocking({
    tenantId,
    resourceIds: ["r0", "r1"],
    range: { startMs: 0, endMs: Date.parse("2100-01-01T00:00:00.000Z") },
  });
  return blocked
    .map((range) => `${range.resourceId}:${range.bookingId}:${range.startMs}:${range.endMs}`)
    .sort();
}

/** I2/I4: no two blocking ranges overlap on one (tenant, resource). */
export function expectNoOverlap(ranges: string[]): void {
  const byResource = new Map<string, [number, number][]>();
  for (const range of ranges) {
    const [resource, , start, end] = range.split(":");
    const list = byResource.get(resource!) ?? [];
    list.push([Number(start), Number(end)]);
    byResource.set(resource!, list);
  }
  for (const list of byResource.values()) {
    list.sort((a, b) => a[0] - b[0]);
    for (let index = 1; index < list.length; index++) {
      expect(list[index]![0]).toBeGreaterThanOrEqual(list[index - 1]![1]);
    }
  }
}

/** Runs `ops` through the services and the model in lockstep, asserting every step. */
export async function runAgainstModel<Tx>(
  adapter: BookingAdapter<Tx>,
  tenantId: string,
  run: Run<Tx>,
  ops: Op[],
  apply: (run: Run<Tx>, op: Op) => Promise<Outcome>,
): Promise<void> {
  const model = new ReferenceModel();

  for (const [step, op] of ops.entries()) {
    const actual = await apply(run, op);

    // The service assigns booking IDs; the model adopts the real one when a create succeeded.
    const newId = op.kind === "create" && "booking" in actual ? actual.booking.id : "none";
    const expected = model.expect(op, run.ids, newId);

    expect(actual, `step ${step}: ${JSON.stringify(op)}`).toEqual(expected);

    const stored = await storedBlockedRanges(adapter, tenantId);
    expect(stored, `step ${step}: blocked ranges`).toEqual(model.blockedRanges());
    expectNoOverlap(stored);
  }
}
