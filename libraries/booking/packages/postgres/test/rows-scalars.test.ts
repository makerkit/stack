import { describe, expect, it } from "vite-plus/test";
import { decodeResource } from "../src/internal/rows/resource.ts";
import {
  decodeJsonObject,
  decodeTimestamp,
  decodeNullableTimestamp,
  decodeString,
  decodeNullableString,
} from "../src/internal/rows/scalars.ts";

const row = {
  id: "r",
  tenant_id: "a",
  version: 1,
  kind: "person",
  name: "Host",
  default_schedule_id: null,
  metadata: { nested: [null, true, 1, "text", { key: false }] },
  archived_at: null,
  created_at: "1770714000123.000",
  updated_at: "1770714000123",
};
const invalid = {
  code: "ADAPTER_ERROR",
  details: expect.objectContaining({ reason: "row_decode_failed" }),
};

describe("shared row scalars (DEC019, R6)", () => {
  it.each([
    ["0", "1970-01-01T00:00:00.000Z"],
    ["-1.000000", "1969-12-31T23:59:59.999Z"],
    ["-62135596800000", "0001-01-01T00:00:00.000Z"],
    ["253402300799999", "9999-12-31T23:59:59.999Z"],
    ["1770714000123.000", "2026-02-10T09:00:00.123Z"],
    ["1762061400000", "2025-11-02T05:30:00.000Z"],
    ["1762065000000", "2025-11-02T06:30:00.000Z"],
  ])("decodes %s without timezone or precision loss", (value, expected) => {
    expect(decodeTimestamp(value, "timestamp")).toBe(expected);
  });
  it.each([
    null,
    undefined,
    0,
    new Date(0),
    "",
    "NaN",
    "Infinity",
    "1e3",
    " 1",
    "1\n",
    "1.001",
    "-0.001",
    "253402300799999.001",
    "9007199254740992",
    "253402300800000",
    "-62135596800001",
  ])("rejects invalid timestamp %s with sanitized details", (value) => {
    expect(() => decodeTimestamp(value, "created_at")).toThrowError(
      expect.objectContaining({
        ...invalid,
        details: { reason: "row_decode_failed", value: "created_at" },
      }),
    );
  });
  it("validates nullable text and timestamp fields", () => {
    expect(decodeNullableTimestamp(null, "at")).toBeNull();
    expect(decodeNullableTimestamp("0", "at")).toBe("1970-01-01T00:00:00.000Z");
    expect(decodeString("", "name")).toBe("");
    expect(decodeNullableString(null, "name")).toBeNull();
    expect(decodeNullableString("s", "name")).toBe("s");
    for (const value of [undefined, 1, false, {}]) {
      expect(() => decodeString(value, "name")).toThrowError(expect.objectContaining(invalid));
      expect(() => decodeNullableString(value, "name")).toThrow();
    }
  });
  it("accepts JSON-only objects including shared subobjects and null prototypes", () => {
    const shared = { a: null };
    for (const value of [row.metadata, {}, Object.create(null), { a: shared, b: shared }]) {
      expect(decodeJsonObject(value, "metadata")).toEqual(value);
    }
  });
  it("rejects non-JSON metadata without invoking accessors", () => {
    const sparse: unknown[] = [];
    sparse.length = 2;
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const accessor = Object.defineProperty({}, "secret", {
      enumerable: true,
      get() {
        throw new Error("secret");
      },
    });
    for (const value of [
      null,
      [],
      "{}",
      undefined,
      new Date(0),
      { x: NaN },
      { x: Infinity },
      { x: undefined },
      { x: () => 1 },
      { x: 1n },
      { x: Symbol() },
      { x: new Date(0) },
      { x: sparse },
      cycle,
      accessor,
      { [Symbol()]: 1 },
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("secret");
          },
        },
      ),
    ])
      expect(() => decodeJsonObject(value, "metadata")).toThrowError(
        expect.objectContaining(invalid),
      );
  });
  it("maps every resource field and validates missing or incompatible values", () => {
    expect(decodeResource(row)).toEqual({
      id: "r",
      tenantId: "a",
      version: 1,
      kind: "person",
      name: "Host",
      defaultScheduleId: null,
      metadata: row.metadata,
      archivedAt: null,
      createdAt: "2026-02-10T09:00:00.123Z",
      updatedAt: "2026-02-10T09:00:00.123Z",
    });
    expect(decodeResource({ ...row, default_schedule_id: "s", archived_at: "0" })).toMatchObject({
      defaultScheduleId: "s",
      archivedAt: "1970-01-01T00:00:00.000Z",
    });
    for (const value of [null, [], 1]) expect(() => decodeResource(value)).toThrow();
    for (const key of Object.keys(row)) {
      expect(() => decodeResource({ ...row, [key]: undefined })).toThrowError(
        expect.objectContaining(invalid),
      );
    }
  });
});
