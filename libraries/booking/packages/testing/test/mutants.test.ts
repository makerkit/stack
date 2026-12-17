import { memoryAdapter } from "@makerkit/booking/memory";
import type { MemoryTransaction } from "@makerkit/booking/memory";
import type { BookingAdapter, BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import { describe, expect, it } from "vite-plus/test";
import { allCases, executeCase } from "../src/index.ts";
import type { ConformanceOptions } from "../src/index.ts";

// A conformance suite that cannot fail proves nothing. Each mutant below breaks one rule of the
// adapter contract; the suite must fail the cases named for it. Mutants are test-only.
type Memory = BookingAdapter<MemoryTransaction>;

const options: ConformanceOptions = {
  name: "mutant",
  concurrency: { connections: 64 },
  rounds: 3,
};

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Swallows every exclusion violation, like ON CONFLICT DO NOTHING hiding a 23P01. */
function swallowConflicts(base: Memory): Memory {
  return {
    ...base,
    async execute(command, runOptions) {
      const result = await base.execute(command, runOptions);
      if (!result.ok && result.reason === "conflict") {
        return { ok: true, replayed: false, bookingId: null, affected: 0 };
      }
      return result;
    },
  };
}

/** Reactivation skips the exclusion re-check (breaks R2). */
function skipReactivationRecheck(base: Memory): Memory {
  return {
    ...base,
    async execute(command, runOptions) {
      const result = await base.execute(command, runOptions);
      const reactivating = command.type === "booking.setStatus" && command.status === "confirmed";
      if (reactivating && !result.ok && result.reason === "conflict") {
        return { ok: true, replayed: false, bookingId: command.bookingId, affected: 1 };
      }
      return result;
    },
  };
}

/** Falls back to other tenants' rows when the tenant has none (breaks R5). */
function leakAcrossTenants(base: Memory): Memory {
  const tenants = new Set<string>();
  return {
    ...base,
    async execute(command, runOptions) {
      tenants.add(command.tenantId);
      return base.execute(command, runOptions);
    },
    read: {
      ...base.read,
      bookings: {
        ...base.read.bookings,
        async get(input, readOptions) {
          const own = await base.read.bookings.get(input, readOptions);
          if (own !== null) return own;
          for (const tenantId of tenants) {
            const found = await base.read.bookings.get({ ...input, tenantId }, readOptions);
            if (found !== null) return found;
          }
          return null;
        },
      },
    },
  };
}

/** Drops milliseconds when reading resources (breaks R6). */
function truncateMilliseconds(base: Memory): Memory {
  return {
    ...base,
    read: {
      ...base.read,
      resources: {
        ...base.read.resources,
        async get(input, readOptions) {
          const resource = await base.read.resources.get(input, readOptions);
          if (resource === null) return null;
          return {
            ...resource,
            createdAt: resource.createdAt.replace(/\.\d{3}Z$/, ".000Z"),
            updatedAt: resource.updatedAt.replace(/\.\d{3}Z$/, ".000Z"),
          };
        },
      },
    },
  };
}

/** Checks the idempotency key, then writes later without claiming it (breaks R4). */
function readThenWriteIdempotency(base: Memory): Memory {
  return {
    ...base,
    async execute(command, runOptions) {
      const claim = "idempotency" in command ? command.idempotency : null;
      if (claim === null || claim === undefined) return base.execute(command, runOptions);

      const existing = await base.read.idempotency.find({
        tenantId: command.tenantId,
        scope: claim.scope,
        key: claim.key,
      });
      if (existing !== null) {
        return { ok: true, replayed: true, bookingId: existing.bookingId, affected: 0 };
      }

      // The gap between the check and the write lets twins all pass the check.
      await tick();
      const withoutClaim: BookingCommand = { ...command, idempotency: null } as BookingCommand;
      return base.execute(withoutClaim, runOptions);
    },
  };
}

/** Rejects losers with a thrown driver-shaped error instead of a conflict result. */
function leakDriverErrors(base: Memory): Memory {
  return {
    ...base,
    async execute(command, runOptions): Promise<CommandResult> {
      const result = await base.execute(command, runOptions);
      if (!result.ok && result.reason === "conflict") {
        throw Object.assign(new Error('23P01 exclusion violation "allocations_no_overlap"'), {
          code: "ADAPTER_ERROR",
        });
      }
      return result;
    },
  };
}

const mutants: { name: string; make: (base: Memory) => Memory; mustFail: string[] }[] = [
  {
    name: "swallowed exclusion violations",
    make: swallowConflicts,
    mustFail: [
      "R1.overlap",
      "R1.buffers",
      "R1.N5",
      "R1.reschedule-race",
      "R3.multi-resource-atomic",
    ],
  },
  {
    name: "reactivation without re-check",
    make: skipReactivationRecheck,
    mustFail: ["R2.cancel-rebook-reactivate", "R2.reactivation-pile-up"],
  },
  { name: "cross-tenant fallback reads", make: leakAcrossTenants, mustFail: ["R5.reads"] },
  {
    name: "millisecond truncation",
    make: truncateMilliseconds,
    mustFail: ["R6.round-trip"],
  },
  {
    name: "non-linearizable idempotency",
    make: readThenWriteIdempotency,
    mustFail: ["R4.replay", "R4.twins-create"],
  },
  {
    name: "driver errors thrown to losers",
    make: leakDriverErrors,
    mustFail: ["R1.N5", "R1.losers-are-sanitized"],
  },
];

describe("the conformance suite fails faulty adapters", () => {
  it("passes an unmodified memory adapter (control)", async () => {
    const results = await Promise.all(
      allCases<MemoryTransaction>().map((conformanceCase) =>
        executeCase(
          conformanceCase,
          async () => ({ adapter: memoryAdapter(), dispose: async () => {} }),
          options,
        ),
      ),
    );

    expect(
      results.filter((result) => result.status === "failed").map((result) => result.id),
    ).toEqual([]);
  }, 60_000);

  for (const mutant of mutants) {
    it(`fails ${mutant.mustFail.join(", ")} for ${mutant.name}`, async () => {
      const results = await Promise.all(
        allCases<MemoryTransaction>().map((conformanceCase) =>
          executeCase(
            conformanceCase,
            async () => ({ adapter: mutant.make(memoryAdapter()), dispose: async () => {} }),
            options,
          ),
        ),
      );

      const failed = new Set(
        results.filter((result) => result.status === "failed").map((result) => result.id),
      );
      for (const id of mutant.mustFail) {
        expect(
          failed.has(id),
          `${id} should fail for ${mutant.name}; failed: ${[...failed].join(", ")}`,
        ).toBe(true);
      }
    }, 60_000);
  }
});
