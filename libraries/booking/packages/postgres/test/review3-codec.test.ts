import type { JsonObject } from "@makerkit/booking";
import { describe, expect, it } from "vite-plus/test";
import { decodeCommandResult, encodeCommand } from "../src/internal/command-codec.ts";
import { decodeJsonObject } from "../src/internal/rows/scalars.ts";
import { readCommandCandidate } from "./helpers/install-command-candidate.ts";
import { decodeBookingEvent } from "../src/internal/rows/booking.ts";
import { createEventReads } from "../src/internal/reads/events.ts";
import { insertOnlyHost } from "./helpers/insert-only-commands.ts";

function nested(levels: number): JsonObject {
  let value: JsonObject = { leaf: true };
  for (let level = 1; level < levels; level++) value = { child: value };
  return value;
}

function command(metadata: JsonObject) {
  const host = insertOnlyHost();
  if (host.type !== "resource.upsert") throw new Error("host fixture required");
  return { ...host, resource: { ...host.resource, metadata } };
}

describe("DEC013 codec and decoder invariants", () => {
  it("AB1: anything the codec accepts the decoders can read at depth 64", () => {
    const wire = JSON.parse(encodeCommand(command(nested(64))));
    expect(decodeJsonObject(wire.resource.metadata, "metadata")).toEqual(nested(64));
  });
  it("AB1: depth 65 is rejected by codec and decoder", () => {
    expect(() => encodeCommand(command(nested(65)))).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({
          reason: "metadata_too_deep",
          path: ["command", "resource", "metadata", ...Array<string>(29).fill("child")],
        }),
      }),
    );
    expect(() => decodeJsonObject(nested(65), "metadata")).toThrowError(
      expect.objectContaining({
        code: "ADAPTER_ERROR",
        details: expect.objectContaining({ reason: "row_decode_failed" }),
      }),
    );
  });
  it("AB1: rejects 100k-depth input in less than 100 ms", () => {
    const input = command(nested(100_000));
    const start = performance.now();
    expect(() => encodeCommand(input)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason: "metadata_too_deep" }),
      }),
    );
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("AB1: array containers count toward the same 64-level limit", () => {
    const accepted = { array: [nested(62)] };
    const wire = JSON.parse(encodeCommand(command(accepted)));
    expect(decodeJsonObject(wire.resource.metadata, "metadata")).toEqual(accepted);

    expect(() => encodeCommand(command({ array: [nested(63)] }))).toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({ reason: "metadata_too_deep" }),
      }),
    );
  });

  it.each([undefined, 0, -1, 1.5, 2147483648, "1"])(
    "WP1: rejects invalid stored event sequence %s",
    (sequence) => {
      expect(() =>
        decodeBookingEvent({
          id: "e",
          tenant_id: "a",
          booking_id: "b",
          type: "created",
          occurred_at: "0",
          payload: {},
          sequence,
        }),
      ).toThrowError(
        expect.objectContaining({ details: { reason: "row_decode_failed", value: "sequence" } }),
      );
    },
  );

  it("RR4: maps the private clock-skew result to VALIDATION_FAILED", () => {
    expect(() => decodeCommandResult({ ok: false, reason: "idempotency_clock_skew" })).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "idempotency_clock_skew", value: "command.idempotency.expiresAt" },
      }),
    );
  });
  it("AB4: every resource lock hashes an unambiguous JSON tuple", () => {
    const hashes = readCommandCandidate().match(/hashtextextended\([^\n]+/g);
    expect(hashes).toHaveLength(3);
    for (const hash of hashes ?? []) expect(hash).toContain("jsonb_build_array(tenant,");
  });
  it("WP1: projects and orders history by sequence", async () => {
    const statements: string[] = [];
    const events = createEventReads({
      async query<R>(statement: string) {
        statements.push(statement);
        return {
          rows: [
            {
              id: "e",
              tenant_id: "a",
              booking_id: "b",
              type: "created",
              occurred_at: "0",
              payload: {},
              sequence: 7,
            },
          ] as R[],
        };
      },
    });
    expect((await events.list({ tenantId: "a", bookingId: "b" })).events[0]).toMatchObject({
      sequence: 7,
    });
    expect(statements[0]).toMatch(/order by .*sequence/);
  });
});
